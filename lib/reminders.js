'use strict';

/**
 * Reusable, idempotent Smart Reminders engine for ArixSchool.
 * Runs both via scheduled Vercel Cron (`/api/cron?job=smart_reminders`)
 * and via authorised manual trigger (`api/v2.js` -> `run_smart_reminders`).
 *
 * Strictly enforces user notification preferences (`reminder_frequency`, `important_alerts`,
 * `routine_updates`) via `lib/notifications.js`.
 */

const {
  insertBatchDetailed,
  resolveStudentContext,
  safeText
} = require('./notifications');
const { audit } = require('./security');

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function addDaysIso(isoDate, deltaDays) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

async function qRows(q, label) {
  const { data, error } = await q;
  if (error) {
    console.error(`[ArixSchool Reminders] ${label}:`, error.code || error.message);
    throw new Error(`${label} failed`);
  }
  return data || [];
}

/**
 * Execute all smart reminders for a single school idempotently for `today`.
 * Never duplicates an alert with the same (user_id, title, attendance_date).
 */
async function runSmartRemindersForSchool(db, schoolId, actorUser = null) {
  const today = todayIso();
  const in3Days = addDaysIso(today, 3);
  const in14Days = addDaysIso(today, 14);

  const [existingToday, overdueLoans, dueFees, docs, adminStaff] = await Promise.all([
    qRows(
      db.from('user_notifications').select('user_id,title').eq('school_id', schoolId).eq('attendance_date', today).limit(2000),
      'dedupe notifs'
    ),
    qRows(
      db.from('library_loans').select('id,student_id,due_date,book_id').eq('school_id', schoolId).is('returned_at', null).lt('due_date', today).limit(200),
      'overdue loans'
    ),
    qRows(
      db.from('fee_invoices').select('id,student_id,fee_head,due_date,invoice_no').eq('school_id', schoolId).neq('status', 'paid').neq('status', 'cancelled').lte('due_date', in3Days).limit(200),
      'due fees'
    ),
    qRows(
      db.from('school_module_records').select('id,title,data').eq('school_id', schoolId).eq('module_key', 'documents').neq('status', 'archived').limit(300),
      'expiring docs'
    ),
    qRows(
      db.from('school_users').select('id,role').eq('school_id', schoolId).eq('active', true).in('role', ['principal', 'hr_manager']).limit(50),
      'admin staff for doc reminders'
    )
  ]);

  const dedupe = new Set(existingToday.map(n => `${n.user_id}|${n.title}`));
  const candidateRows = [];

  function queueUnique(userId, studentId, title, body, status) {
    if (!userId) return;
    const safeTitle = safeText(title, 140);
    const key = `${userId}|${safeTitle}`;
    if (dedupe.has(key)) return;
    dedupe.add(key);
    candidateRows.push({
      school_id: schoolId,
      user_id: userId,
      student_id: studentId || null,
      title: safeTitle,
      body: safeText(body, 400),
      status,
      attendance_date: today,
      is_read: false
    });
  }

  // Resolve student names & linked parents for overdue library loans and due fees
  const allStudentIds = [...new Set([
    ...overdueLoans.map(l => l.student_id),
    ...dueFees.map(f => f.student_id)
  ].filter(Boolean))];
  const stuCtx = allStudentIds.length
    ? await resolveStudentContext(db, schoolId, allStudentIds)
    : { activeStudentIds: [], studentById: new Map(), classLabelByStudent: new Map(), parentsByStudent: new Map() };
  const activeStuSet = new Set(stuCtx.activeStudentIds);

  // 1. Overdue library books -> notify student + linked parents
  for (const l of overdueLoans) {
    if (!activeStuSet.has(l.student_id)) continue;
    const studentName = stuCtx.studentById.get(l.student_id) || 'Student';
    queueUnique(
      l.student_id,
      l.student_id,
      'Reminder: Overdue Library Book',
      `Your library book was due on ${l.due_date}. Please return it to the library.`,
      'library'
    );
    for (const parentId of (stuCtx.parentsByStudent.get(l.student_id) || [])) {
      queueUnique(
        parentId,
        l.student_id,
        `Library Reminder: ${studentName}`,
        `${studentName} has an overdue library book that was due on ${l.due_date}.`,
        'library'
      );
    }
  }

  // 2. Upcoming & overdue fee due dates (<= in3Days) -> notify student + linked parents
  for (const f of dueFees) {
    if (!activeStuSet.has(f.student_id)) continue;
    const studentName = stuCtx.studentById.get(f.student_id) || 'Student';
    const isOverdue = f.due_date < today;
    const titlePrefix = isOverdue ? 'Overdue Fee' : 'Fee Due Soon';
    queueUnique(
      f.student_id,
      f.student_id,
      `${titlePrefix}: ${f.fee_head}`,
      `Invoice ${f.invoice_no} ${isOverdue ? 'was due' : 'is due'} on ${f.due_date}.`,
      'fees'
    );
    for (const parentId of (stuCtx.parentsByStudent.get(f.student_id) || [])) {
      queueUnique(
        parentId,
        f.student_id,
        `${titlePrefix} (${studentName}): ${f.fee_head}`,
        `Invoice ${f.invoice_no} for ${studentName} ${isOverdue ? 'was due' : 'is due'} on ${f.due_date}.`,
        'fees'
      );
    }
  }

  // 3. Expiring documents (within 14 days) -> notify active principals & HR managers (and triggering actor if applicable)
  const expDocs = docs.filter(d => d.data?.expiry_date && d.data.expiry_date >= today && d.data.expiry_date <= in14Days);
  if (expDocs.length) {
    const docRecipients = new Set(adminStaff.map(u => u.id));
    if (actorUser?.id) docRecipients.add(actorUser.id);
    const title = `${expDocs.length} Document(s) Expiring Soon`;
    const body = `Documents expiring by ${in14Days}: ${expDocs.slice(0, 3).map(d => d.title).join(', ')}.`;
    for (const recipientId of docRecipients) {
      queueUnique(recipientId, null, title, body, 'document');
    }
  }

  const delivery = await insertBatchDetailed(db, candidateRows, { isReminder: true });

  if (actorUser) {
    await audit(db, actorUser, 'smart_reminders_run', 'notifications', null, {
      sentCount: delivery.delivered,
      skippedByPreference: delivery.skippedByPreference,
      failedCount: delivery.failed,
      trigger: 'manual'
    });
  } else {
    // Scheduled cron audit record (non-blocking)
    try {
      await db.from('audit_events').insert({
        school_id: schoolId,
        actor_user_id: null,
        action: 'smart_reminders_cron_run',
        entity_type: 'notifications',
        entity_id: null,
        metadata: {
          sentCount: delivery.delivered,
          skippedByPreference: delivery.skippedByPreference,
          failedCount: delivery.failed,
          trigger: 'scheduled_cron',
          date: today
        }
      });
    } catch {}
  }

  return {
    ok: delivery.ok,
    schoolId,
    date: today,
    sentCount: delivery.delivered,
    skippedByPreference: delivery.skippedByPreference,
    failedCount: delivery.failed,
    errors: delivery.errors
  };
}

module.exports = {
  runSmartRemindersForSchool
};
