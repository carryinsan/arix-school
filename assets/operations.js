'use strict';
(() => {
  const root = document.getElementById('operations-app');
  if (!root) return;
  const body = document.body;
  const pageModule = body.dataset.module || '';
  const pageMode = body.dataset.mode || 'module';
  const esc = value => String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  const dateLabel = value => {
    if (!value) return '—';
    const d = new Date(String(value).length === 10 ? `${value}T12:00:00` : value);
    return Number.isNaN(d.getTime()) ? esc(value) : d.toLocaleDateString(undefined, { year:'numeric', month:'short', day:'numeric' });
  };
  const money = value => value === null || value === undefined || value === '' ? '—' : new Intl.NumberFormat('en-IN', { style:'currency', currency:'INR', maximumFractionDigits:2 }).format(Number(value));
  const when = value => value ? dateLabel(value) : '—';
  const statusLabel = value => String(value || 'active').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const downloadCsv = (filename, columns, data) => {
    const cell = value => `"${String(value === undefined || value === null ? '' : value).replace(/"/g, '""')}"`;
    const csv = [columns.map(cell).join(','), ...data.map(row => row.map(cell).join(','))].join('\r\n');
    const blob = new Blob(['\ufeff', csv], { type:'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const api = async (action, data = {}) => {
    let response;
    try {
      response = await fetch('/api/operations', { method:'POST', credentials:'same-origin', headers:{ 'Content-Type':'application/json', 'Accept':'application/json' }, body:JSON.stringify({ action, ...data }) });
    } catch { throw new Error('Network connection failed. Check your internet connection and retry.'); }
    let result = {};
    try { result = await response.json(); } catch {}
    if (!response.ok || result.ok === false) {
      const error = new Error(result.error || 'Request failed. Please retry.');
      error.status = response.status; error.code = result.code; throw error;
    }
    return result;
  };
  const auth = async (action, data = {}) => {
    let response;
    try {
      response = await fetch('/api/auth', { method:'POST', credentials:'same-origin', headers:{ 'Content-Type':'application/json', 'Accept':'application/json' }, body:JSON.stringify({ action, ...data }) });
    } catch { throw new Error('Network connection failed. Check your internet connection and retry.'); }
    let result = {};
    try { result = await response.json(); } catch {}
    if (!response.ok || result.ok === false) throw new Error(result.error || 'Sign-in request failed.');
    return result;
  };
  const MODULES = {
    school_setup: { title:'School setup', subtitle:'Academic years, terms, settings, and campuses', roles:['principal'], types:[
      ['academic_year','Academic year',false,false,false,true,[['startDate','Start date','date'],['endDate','End date','date'],['isCurrent','Current year','select',['No','Yes']]]],
      ['term','Term / semester',false,false,false,true,[['startDate','Start date','date'],['endDate','End date','date'],['academicYear','Academic year','text']]],
      ['school_subject','Subject catalogue entry',false,true,false,false,[['subjectCode','Subject code','text'],['teacherName','Assigned teacher name','text'],['displayOrder','Display order','number']]],
      ['class_section_note','Class / section setup note',false,true,false,false,[['classTeacher','Class teacher','text'],['room','Room','text'],['capacity','Capacity','number']]],
      ['school_setting','School setting / branding',false,false,false,false,[['settingKey','Setting key','text'],['settingValue','Setting value','textarea'],['effectiveFrom','Effective from','date']]],
      ['academic_calendar','Holiday / school calendar event',false,false,false,true,[['eventType','Event type','select',['Holiday','Examination','Meeting','School event','Other']],['startDate','Start date','date'],['endDate','End date','date']]],
      ['campus','Campus / branch record',false,false,false,false,[['address','Campus address','textarea'],['contact','Contact','text'],['campusCode','Campus code','text']]]
    ]},
    academics: { title:'Teaching & academics', subtitle:'Timetables, lesson planning, assessments, learning materials, progress', roles:['principal','academic_admin','teacher'], types:[
      ['timetable_entry','Timetable entry',true,true,false,true,[['day','Day','select',['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']],['startTime','Start time','time'],['endTime','End time','time'],['subject','Subject','text'],['room','Room','text'],['teacher','Teacher','text']]],
      ['substitute','Substitute teacher assignment',false,true,false,true,[['absentTeacher','Absent teacher','text'],['substituteTeacher','Substitute teacher','text'],['periods','Periods','text']]],
      ['lesson_plan','Lesson plan',true,true,false,true,[['subject','Subject','text'],['unit','Unit / chapter','text'],['learningObjectives','Learning objectives','textarea'],['resources','Resources','textarea']]],
      ['syllabus','Syllabus / curriculum unit',false,true,false,true,[['subject','Subject','text'],['academicYear','Academic year','text'],['topics','Topics','textarea'],['completionPercent','Completion %','number']]],
      ['homework','Homework / assignment',true,true,false,true,[['subject','Subject','text'],['instructions','Instructions','textarea'],['submissionType','Submission type','select',['Written','File upload','Online quiz','Project']],['resubmissionsAllowed','Resubmissions allowed','select',['No','Yes']]]],
      ['assignment','Assignment feedback / rubric',true,true,false,true,[['subject','Subject','text'],['rubric','Rubric','textarea'],['score','Score','number'],['feedback','Feedback','textarea']]],
      ['quiz','Quiz / objective test',true,true,false,true,[['subject','Subject','text'],['questionCount','Question count','number'],['timeLimitMinutes','Time limit (minutes)','number'],['maxMarks','Maximum marks','number']]],
      ['question_bank','Question bank entry',false,true,false,false,[['subject','Subject','text'],['topic','Topic','text'],['question','Question','textarea'],['answerKey','Answer key (restricted)','textarea'],['marks','Marks','number']]],
      ['exam_schedule','Exam schedule',false,true,false,true,[['examName','Exam name','text'],['subject','Subject','text'],['startTime','Start time','time'],['room','Room','text'],['maximumMarks','Maximum marks','number']]],
      ['assessment_plan','Assessment / grading plan',false,true,false,true,[['assessmentType','Assessment type','select',['Test','Exam','Project','Practical','Oral']],['subject','Subject','text'],['maximumMarks','Maximum marks','number'],['gradingScale','Grading scale','text']]],
      ['learning_resource','Learning resource / course module',false,true,false,true,[['subject','Subject','text'],['resourceType','Resource type','select',['Document','Video link','Worksheet','Presentation','Course module']],['resourceLocation','Resource location / URL','text'],['description','Description','textarea']]],
      ['student_portfolio','Student portfolio / project',true,true,false,true,[['subject','Subject','text'],['projectTitle','Project title','text'],['skills','Skills / competencies','textarea'],['review','Teacher review','textarea']]],
      ['remedial_plan','Remedial-learning plan',true,true,false,true,[['subject','Subject','text'],['learningNeed','Learning need','textarea'],['practicePlan','Practice plan','textarea'],['reviewDate','Review date','date']]],
      ['report_card_note','Report-card / moderated result note',true,true,false,true,[['academicYear','Academic year','text'],['term','Term','text'],['gradingTemplate','Grading template','text'],['moderationNotes','Moderation notes','textarea']]],
      ['teaching_calendar','Teaching calendar item',false,true,false,true,[['subject','Subject','text'],['lessonTopic','Lesson topic','text'],['lessonType','Lesson type','text']]]
    ]},
    communications: { title:'Notices & communication', subtitle:'Notices, circulars, parent–teacher messages, read acknowledgements', roles:['principal','teacher','admissions_officer','receptionist'], types:[
      ['notice','Digital notice / announcement',false,true,false,true,[['audience','Audience','select',['All school','Class','Parents','Students','Staff']],['language','Language','select',['English','Gujarati','Hindi']],['body','Notice text','textarea'],['requiresAcknowledgement','Read acknowledgement required','select',['No','Yes']]]],
      ['circular','Circular / downloadable form',false,true,false,true,[['circularNumber','Circular number','text'],['audience','Audience','text'],['documentLocation','Document location / URL','text'],['summary','Summary','textarea']]],
      ['parent_teacher_message','Parent–teacher communication record',true,true,false,true,[['channel','Channel','select',['In person','Phone','Email','App message']],['topic','Topic','text'],['summary','Summary','textarea'],['followUpDate','Follow-up date','date']]],
      ['translated_notice','Translated notice',false,true,false,true,[['sourceLanguage','Source language','text'],['targetLanguage','Target language','select',['Gujarati','Hindi','English']],['translatedText','Translated text','textarea'],['reviewedBy','Reviewed by','text']]],
      ['read_acknowledgement','Notice acknowledgement',true,true,false,true,[['noticeReference','Notice reference','text'],['acknowledgedBy','Acknowledged by','text'],['acknowledgementNote','Note','textarea']]],
      ['announcement','Staff announcement',false,false,false,true,[['audience','Audience','text'],['body','Announcement','textarea']]],
      ['meeting_record','Parent–teacher meeting record',true,true,false,true,[['meetingDate','Meeting date','date'],['attendees','Attendees','text'],['discussion','Discussion summary','textarea'],['actions','Follow-up actions','textarea']]]
    ]},
    finance: { title:'Fees & finance', subtitle:'Live invoice ledger, payment verification, concessions, refunds, expenses, reconciliations', roles:['principal','finance_officer'], types:[
      ['fee_structure','Fee structure',false,true,true,true,[['academicYear','Academic year','text'],['feeHead','Fee head','text'],['instalment','Instalment','text'],['classLabel','Class / section','text']]],
      ['concession','Discount / concession approval',true,true,true,true,[['academicYear','Academic year','text'],['reason','Reason','textarea'],['approvedBy','Approver','text'],['approvalReference','Approval reference','text']]],
      ['scholarship','Scholarship record',true,true,true,true,[['academicYear','Academic year','text'],['sponsor','Sponsor / scheme','text'],['eligibility','Eligibility notes','textarea'],['approvalReference','Approval reference','text']]],
      ['refund','Refund request / record',true,true,true,true,[['invoiceNumber','Invoice number','text'],['reason','Reason','textarea'],['approvalReference','Approval reference','text'],['transactionReference','Refund transaction reference','text']]],
      ['expense','School expense',false,false,true,true,[['expenseCategory','Expense category','text'],['vendor','Vendor','text'],['invoiceReference','Supplier invoice reference','text'],['paymentMethod','Payment method','select',['Cash','Cheque','Bank transfer','Other']],['approvalReference','Approval reference','text']]],
      ['reconciliation','Payment reconciliation',false,false,true,true,[['provider','Bank / provider','text'],['statementPeriod','Statement period','text'],['statementReference','Statement reference','text'],['variance','Variance amount','number'],['notes','Reconciliation notes','textarea']]],
      ['accounting_export','Accounting export log',false,false,false,true,[['system','Accounting system','text'],['period','Period','text'],['exportFileReference','Export file reference','text'],['reviewedBy','Reviewed by','text']]],
      ['finance_note','Finance follow-up',true,true,false,true,[['topic','Topic','text'],['details','Details','textarea']]]
    ]},
    staff: { title:'Staff HR & leave', subtitle:'Leave workflows, employee documents, staff attendance, payroll records, substitutions', roles:['principal','hr_manager'], types:[
      ['employee','Staff employment record',false,false,false,false,[['employeeId','Employee ID','text'],['department','Department','text'],['designation','Designation','text'],['employmentType','Employment type','select',['Permanent','Contract','Part time','Other']],['joinDate','Join date','date'],['email','Work email','text']]],
      ['leave_request','Staff leave request',false,false,false,true,[['staffLoginId','Staff login ID','text'],['leaveType','Leave type','select',['Casual','Sick','Earned','Unpaid','Other']],['startDate','Start date','date'],['endDate','End date','date'],['reason','Reason','textarea'],['decisionNote','Approval / rejection note','textarea']]],
      ['staff_attendance','Staff attendance',false,false,false,true,[['staffLoginId','Staff login ID','text'],['checkIn','Check-in time','time'],['checkOut','Check-out time','time'],['attendanceStatus','Attendance status','select',['Present','Late','Absent','Leave']]]],
      ['employment_document','Employment document register',false,false,false,true,[['staffLoginId','Staff login ID','text'],['documentType','Document type','text'],['expiryDate','Expiry date','date'],['documentReference','Secure document reference','text']]],
      ['payroll_run','Payroll run / export',false,false,true,true,[['period','Payroll period','text'],['staffCount','Staff count','number'],['statusNote','Payroll review notes','textarea'],['exportReference','Export reference','text']]],
      ['salary_slip','Salary slip record',false,false,true,true,[['staffLoginId','Staff login ID','text'],['period','Salary period','text'],['deductions','Deductions','number'],['netPay','Net pay','number'],['slipReference','Salary slip reference','text']]],
      ['staff_announcement','Confidential staff announcement',false,false,false,true,[['audience','Audience / department','text'],['message','Message','textarea']]],
      ['substitute_request','Teacher substitution request',false,true,false,true,[['absentStaff','Absent staff member','text'],['classLabel','Class / section','text'],['periods','Periods','text'],['suggestedSubstitute','Suggested substitute','text']]],
      ['staff_training','Staff training / appraisal',false,false,false,true,[['topic','Training / appraisal topic','text'],['provider','Provider / reviewer','text'],['completionDate','Completion date','date'],['outcome','Outcome','textarea']]]
    ]},
    transport: { title:'Transport operations', subtitle:'Routes, stops, allocations, boarding, GPS integration records, route incidents', roles:['principal','transport_manager'], types:[
      ['vehicle','Bus / vehicle register',false,false,false,false,[['vehicleNumber','Vehicle registration','text'],['capacity','Seating capacity','number'],['driverName','Driver name','text'],['driverContact','Driver contact','text'],['fitnessExpiry','Fitness / permit expiry','date'],['insuranceExpiry','Insurance expiry','date']]],
      ['route','Transport route',false,false,true,false,[['routeCode','Route code','text'],['startPoint','Start point','text'],['endPoint','End point','text'],['vehicleNumber','Vehicle registration','text'],['driverName','Driver name','text'],['routeNotes','Route notes','textarea']]],
      ['stop','Route stop',false,false,false,true,[['routeCode','Route code','text'],['stopName','Stop name','text'],['pickupTime','Pickup time','time'],['dropoffTime','Drop-off time','time'],['sequence','Stop sequence','number']]],
      ['route_assignment','Student route allocation',true,true,true,true,[['routeCode','Route code','text'],['stopName','Assigned stop','text'],['pickupTime','Pickup time','time'],['dropoffTime','Drop-off time','time'],['effectiveFrom','Effective from','date']]],
      ['boarding_event','Student boarding / drop-off event',true,true,false,true,[['routeCode','Route code','text'],['stopName','Stop','text'],['eventType','Event','select',['Boarded','Dropped off','Absent','Missed']],['recordedBy','Recorded by','text']]],
      ['gps_event','GPS / arrival estimate integration event',false,false,false,true,[['provider','GPS provider','text'],['vehicleNumber','Vehicle registration','text'],['latitude','Latitude','text'],['longitude','Longitude','text'],['eta','Arrival estimate','text'],['externalEventId','Provider event ID','text']]],
      ['transport_incident','Transport incident / delay',true,true,false,true,[['routeCode','Route code','text'],['incidentType','Incident type','select',['Delay','Breakdown','Route change','Safety','Other']],['details','Details','textarea'],['parentAlertSent','Parent alert sent','select',['No','Yes']]]],
      ['route_change','Transport route change request',true,true,false,true,[['currentRoute','Current route','text'],['requestedRoute','Requested route','text'],['reason','Reason','textarea'],['decisionNote','Decision note','textarea']]]
    ]},
    admissions: { title:'Admissions & student records', subtitle:'Enquiries, applications, decisions, documents, certificates, campaigns, alumni', roles:['principal','admissions_officer'], types:[
      ['enquiry','Online / office enquiry',false,false,false,true,[['guardianName','Parent / guardian name','text'],['contact','Phone / email','text'],['requestedClass','Requested class','text'],['source','Enquiry source','select',['Website','Phone','Walk-in','Referral','Campaign','Other']],['followUpDate','Follow-up date','date']]],
      ['application','Admission application',false,false,false,true,[['applicationNumber','Application number','text'],['applicantName','Applicant name','text'],['requestedClass','Requested class','text'],['guardianName','Parent / guardian','text'],['contact','Contact','text'],['documentChecklist','Document checklist','textarea']]],
      ['admission_decision','Admission decision / enrolment note',true,true,false,true,[['applicationNumber','Application number','text'],['decision','Decision','select',['Accepted','Rejected','Waitlisted','More information needed']],['decisionDate','Decision date','date'],['comments','Comments','textarea']]],
      ['admission_document','Student document / certificate register',true,true,false,true,[['documentType','Document type','text'],['documentNumber','Document number','text'],['issuedDate','Issue date','date'],['secureFileReference','Secure file reference','text']]],
      ['certificate','Certificate / bonafide / leaving certificate',true,true,false,true,[['certificateType','Certificate type','select',['Bonafide','Leaving certificate','Transfer certificate','Character certificate','Other']],['certificateNumber','Certificate number','text'],['issueDate','Issue date','date'],['authorizedSigner','Authorized signer','text']]],
      ['admission_campaign','Admission campaign',false,false,false,true,[['campaignChannel','Channel','select',['Website','Email','SMS provider','Social media','Print']],['startDate','Start date','date'],['endDate','End date','date'],['landingPage','Landing page','text']]],
      ['website_content','School website content',false,false,false,true,[['page','Page / section','text'],['language','Language','select',['English','Gujarati','Hindi']],['content','Content','textarea'],['publishAt','Publish date','date']]],
      ['alumni_profile','Alumni profile / communication consent',false,false,false,false,[['graduationYear','Graduation year','text'],['contact','Contact','text'],['consentToContact','Consent to contact','select',['No','Yes']],['notes','Notes','textarea']]]
    ]},
    library: { title:'Library & circulation', subtitle:'Catalogue, live copy availability, issue/return ledger, overdue and fine records', roles:['principal','librarian'], types:[
      ['library_fine','Library fine record',true,true,true,true,[['loanReference','Loan reference','text'],['reason','Fine reason','text'],['paymentStatus','Payment status','select',['Pending','Paid','Waived']],['approvedBy','Approved by','text']]],
      ['library_policy','Library policy / loan period',false,false,false,false,[['loanDays','Loan period (days)','number'],['maxBooks','Maximum books per student','number'],['renewalAllowed','Renewals allowed','select',['No','Yes']],['policyText','Policy','textarea']]],
      ['library_requisition','Library purchase requisition',false,false,true,true,[['requestedTitle','Requested book / resource','text'],['supplier','Supplier','text'],['quantity','Quantity','number'],['approvalReference','Approval reference','text']]]
    ]},
    inventory: { title:'Inventory & assets', subtitle:'Supplies, assets, purchase requests, requisitions, equipment servicing', roles:['principal','inventory_manager','librarian'], types:[
      ['inventory_item','Inventory / supply item',false,false,true,false,[['itemCode','Item code','text'],['category','Category','text'],['quantity','Quantity','number'],['unit','Unit','text'],['location','Storage location','text'],['reorderLevel','Reorder threshold','number']]],
      ['asset','Asset register entry',false,false,true,false,[['assetTag','Asset tag','text'],['assetCategory','Asset category','text'],['serialNumber','Serial number','text'],['location','Location','text'],['purchaseDate','Purchase date','date'],['warrantyExpiry','Warranty expiry','date']]],
      ['requisition','Requisition / approval',false,false,true,true,[['requestedBy','Requested by','text'],['itemList','Requested items','textarea'],['justification','Justification','textarea'],['approver','Approver','text']]],
      ['purchase_order','Purchase order',false,false,true,true,[['supplier','Supplier','text'],['purchaseOrderNo','Purchase order number','text'],['itemList','Items','textarea'],['expectedDelivery','Expected delivery','date'],['invoiceReference','Invoice reference','text']]],
      ['equipment_maintenance','Equipment maintenance',false,false,true,true,[['assetTag','Asset tag','text'],['serviceProvider','Service provider','text'],['serviceDate','Service date','date'],['nextServiceDate','Next service date','date'],['workDetails','Work details','textarea']]],
      ['stock_movement','Stock movement / issue',false,false,true,true,[['itemCode','Item code','text'],['movementType','Movement type','select',['Received','Issued','Adjusted','Transferred']],['quantity','Quantity','number'],['reason','Reason','textarea']]]
    ]},
    services: { title:'Additional school services', subtitle:'Visitors, appointments, events, clubs, hostel, canteen, alumni and activities', roles:['principal','receptionist','activities_manager','hostel_manager','canteen_manager','teacher'], types:[
      ['visitor','Visitor register',false,false,false,true,[['visitorName','Visitor name','text'],['organization','Organization','text'],['purpose','Purpose','text'],['host','Staff host','text'],['checkInTime','Check-in time','text'],['checkOutTime','Check-out time','text']]],
      ['appointment','Appointment record',false,false,false,true,[['personName','Person name','text'],['purpose','Purpose','text'],['staffMember','Staff member','text'],['appointmentTime','Appointment time','text'],['outcome','Outcome','textarea']]],
      ['event','School event',false,true,true,true,[['eventType','Event type','text'],['venue','Venue','text'],['startTime','Start time','text'],['endTime','End time','text'],['registrationRequired','Registration required','select',['No','Yes']]]],
      ['club','Club / extracurricular group',false,true,false,false,[['clubName','Club name','text'],['clubLead','Club lead','text'],['meetingSchedule','Meeting schedule','text'],['capacity','Capacity','number']]],
      ['competition','Competition / activity',true,true,false,true,[['competitionName','Competition name','text'],['category','Category','text'],['result','Result / award','text'],['supervisor','Supervisor','text']]],
      ['hostel_assignment','Hostel / boarding assignment',true,true,true,true,[['hostel','Hostel','text'],['room','Room','text'],['bed','Bed','text'],['checkInDate','Check-in date','date'],['checkOutDate','Check-out date','date']]],
      ['hostel_incident','Hostel incident',true,true,false,true,[['hostel','Hostel','text'],['location','Location','text'],['details','Details','textarea'],['guardianInformed','Guardian informed','select',['No','Yes']]]],
      ['canteen_transaction','Canteen account / transaction integration',true,true,true,true,[['provider','Canteen provider','text'],['transactionReference','Provider transaction reference','text'],['transactionDate','Transaction date','date'],['reconciled','Reconciled','select',['No','Yes']]]],
      ['alumni_event','Alumni event',false,false,false,true,[['eventName','Event name','text'],['graduationYears','Graduation years','text'],['registrationLink','Registration reference / URL','text']]],
      ['activity_registration','Activity registration',true,true,false,true,[['activity','Activity','text'],['guardianConsent','Guardian consent','select',['Pending','Granted','Declined']],['notes','Notes','textarea']]]
    ]},
    health: { title:'Restricted health & incident records', subtitle:'Access restricted to the principal and explicitly authorized health staff', roles:['principal','health_officer'], types:[
      ['health_record','School-health record',true,true,false,true,[['recordDate','Record date','date'],['category','Category','text'],['actionTaken','Action taken','textarea'],['followUpDate','Follow-up date','date'],['authorizedContact','Authorized contact notified','select',['No','Yes']]]],
      ['student_incident','Student incident record',true,true,false,true,[['incidentDate','Incident date','date'],['location','Location','text'],['incidentType','Incident type','text'],['response','Response','textarea'],['guardianContacted','Guardian contacted','select',['No','Yes']]]],
      ['health_alert','Health or safety alert',false,true,false,true,[['audience','Restricted audience','text'],['alertText','Alert text','textarea'],['expiryDate','Expiry date','date']]],
      ['incident_followup','Incident follow-up',true,true,false,true,[['incidentReference','Incident reference','text'],['followUpDate','Follow-up date','date'],['resolution','Resolution','textarea']]]
    ]},
    family_services: { title:'Family requests', subtitle:'Submit and track authorized leave, transport-change, meeting and activity requests', roles:['principal','teacher','parent','student','academic_admin','transport_manager','receptionist','activities_manager'], types:[
      ['leave_application','Student leave application',true,true,false,true,[['leaveType','Leave type','select',['Medical','Family reason','Personal','Other']],['startDate','Start date','date'],['endDate','End date','date'],['reason','Reason','textarea'],['supportingDocumentReference','Supporting document reference','text']]],
      ['transport_change_request','Transport change request',true,true,false,true,[['currentStop','Current pickup / drop-off','text'],['requestedStop','Requested pickup / drop-off','text'],['effectiveDate','Effective date','date'],['reason','Reason','textarea']]],
      ['parent_teacher_meeting','Parent–teacher meeting request',true,true,false,true,[['preferredDate','Preferred date','date'],['preferredTime','Preferred time','text'],['topic','Topic','textarea']]],
      ['extracurricular_registration','Extracurricular activity registration',true,true,false,true,[['activity','Activity','text'],['guardianConsent','Guardian consent','select',['Pending','Granted','Declined']],['notes','Notes','textarea']]]
    ]},
    documents: { title:'School document centre', subtitle:'Upload, securely store, and share school documents using private storage and short-lived download links', roles:['principal','teacher','student','parent','academic_admin','finance_officer','librarian','transport_manager','admissions_officer','hr_manager','inventory_manager','health_officer','receptionist','activities_manager','hostel_manager','canteen_manager'], types:[] }
  };
  const PORTALS = [
    ['operations.html','School operations','Principal · all modules'], ['fees.html','Fees & finance','Finance officers'],
    ['librarian.html','Library','Librarians'], ['transport.html','Transport','Transport managers'],
    ['admissions.html','Admissions','Admissions officers'], ['academics.html','Academics','Academic admins and teachers'],
    ['staff.html','HR & staff','HR managers'], ['inventory.html','Inventory & assets','Inventory managers'],
    ['services.html','School services','Reception, activities, hostel, canteen'], ['health.html','Health & incidents','Restricted health staff'],
    ['school-setup.html','School setup','Principal only'], ['communications.html','Communications','Notices and circulars'],
    ['family.html','Family requests','Parents, students, and assigned reviewers'], ['documents.html','Documents','Private school documents and family records']
  ];
  const STAFF_ROLES = [
    ['academic_admin','Academic administrator'], ['finance_officer','Fees / finance handler'], ['librarian','Librarian'],
    ['transport_manager','Transport manager'], ['admissions_officer','Admissions officer'], ['hr_manager','HR manager'],
    ['inventory_manager','Inventory manager'], ['health_officer','Authorized health officer'], ['receptionist','Receptionist'],
    ['activities_manager','Activities manager'], ['hostel_manager','Hostel manager'], ['canteen_manager','Canteen manager']
  ];
  let state = { user:null, school:null, lookups:{ students:[], classes:[] }, records:[], editing:null, invoices:[], payments:[], books:[], loans:[], documents:[], staff:[], toastTimer:null };
  const DOC_ROLE_CATEGORIES = {
    principal:['admissions','student_record','staff','health','leave_supporting','library','general'],
    teacher:['student_record','leave_supporting','general'], student:['student_record','leave_supporting'], parent:['student_record','leave_supporting'],
    academic_admin:['admissions','student_record','leave_supporting','general'], finance_officer:['student_record','general'],
    librarian:['library','general'], transport_manager:['student_record','leave_supporting','general'],
    admissions_officer:['admissions','student_record','general'], hr_manager:['staff','general'], inventory_manager:['general'],
    health_officer:['health','general'], receptionist:['admissions','student_record','general'],
    activities_manager:['student_record','general'], hostel_manager:['student_record','general'], canteen_manager:['general']
  };
  const DOC_CATEGORIES = { admissions:'Admissions', student_record:'Student record', staff:'Staff / HR', health:'Restricted health', leave_supporting:'Leave supporting document', library:'Library', general:'General school document' };
  const allowedFamilyTypes = { leave_application:['principal','academic_admin','teacher'], transport_change_request:['principal','transport_manager'], parent_teacher_meeting:['principal','teacher','receptionist'], extracurricular_registration:['principal','teacher','activities_manager'] };
  const typesForUser = () => { const all = MODULES[pageModule]?.types || []; if (pageModule !== 'family_services' || ['principal','parent','student'].includes(state.user?.role)) return all; return all.filter(item => (allowedFamilyTypes[item[0]] || []).includes(state.user?.role)); };
  const typeSpec = id => typesForUser().find(x => x[0] === id);
  const typeLabel = id => typeSpec(id)?.[1] || id;
  const canUse = () => pageMode === 'hub' ? state.user?.role === 'principal' : (state.user?.role === 'principal' || (MODULES[pageModule]?.roles || []).includes(state.user?.role));
  const notify = (message, kind='info') => {
    let box = document.getElementById('op-toast');
    if (!box) { box = document.createElement('div'); box.id = 'op-toast'; box.className = 'op-toast'; document.body.appendChild(box); }
    box.className = `op-toast ${kind}`; box.textContent = message; box.style.display = 'block';
    clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => { box.style.display = 'none'; }, 4500);
  };
  const showError = error => {
    const message = error?.message || 'The action could not be completed.';
    const target = document.getElementById('op-error');
    if (target) { target.textContent = message; target.hidden = false; }
    else notify(message, 'error');
  };
  const clearError = () => { const e = document.getElementById('op-error'); if (e) { e.textContent = ''; e.hidden = true; } };
  const fieldInput = (field, value='') => {
    const [key, label, kind, options] = field;
    if (kind === 'textarea') return `<label class="op-field op-wide"><span>${esc(label)}</span><textarea data-payload-field="${esc(key)}" rows="3" maxlength="4000">${esc(value)}</textarea></label>`;
    if (kind === 'select') return `<label class="op-field"><span>${esc(label)}</span><select data-payload-field="${esc(key)}"><option value="">Choose…</option>${(options || []).map(x => `<option value="${esc(x)}" ${String(value) === String(x) ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></label>`;
    const type = ['date','time','number'].includes(kind) ? kind : 'text';
    return `<label class="op-field"><span>${esc(label)}</span><input data-payload-field="${esc(key)}" type="${type}" maxlength="${type === 'text' ? 400 : ''}" ${type === 'number' ? 'step="any"' : ''} value="${esc(value)}"></label>`;
  };
  const opts = (items, valFn, labelFn, selected='') => `<option value="">Choose…</option>${items.map(item => `<option value="${esc(valFn(item))}" ${String(valFn(item)) === String(selected || '') ? 'selected' : ''}>${esc(labelFn(item))}</option>`).join('')}`;
  const studentLabel = id => {
    const student = state.lookups.students.find(x => x.id === id);
    return student ? `${student.fullName}${student.rollNo ? ` · Roll ${student.rollNo}` : ''}` : id || '—';
  };
  const classLabel = id => {
    const cls = state.lookups.classes.find(x => x.id === id);
    return cls ? `${cls.name}${cls.section ? ` · ${cls.section}` : ''}` : id || '—';
  };
  const statusOptions = ['draft','new','submitted','under_review','approved','rejected','accepted','waitlisted','contacted','active','inactive','open','in_progress','completed','closed','cancelled','pending','pending_verification','verified','published','returned','issued','overdue','partial','paid','unpaid','requested','ordered','received','archived'];

  function baseShell(content, pageTitle, pageSubtitle='') {
    const nav = pageMode === 'hub' ? '' : `<nav class="op-nav"><a href="/operations.html">← Operations hub</a><a href="/fees.html">Fees</a><a href="/librarian.html">Library</a><a href="/transport.html">Transport</a><a href="/admissions.html">Admissions</a><a href="/academics.html">Academics</a><a href="/staff.html">HR & staff</a><a href="/documents.html">Documents</a></nav>`;
    root.innerHTML = `<div class="op-layout"><header class="op-top"><div class="op-brand"><span class="op-mark">A</span><div><b>ArixSchool</b><small>${esc(state.school?.name || 'School operations')} · ${esc(state.school?.school_code || '')}</small></div></div><div class="op-user"><span><b>${esc(state.user?.fullName || '')}</b><small>${esc(statusLabel(state.user?.role))} · ${esc(state.user?.loginId || '')}</small></span><button class="op-btn op-light" id="op-signout" type="button">Sign out</button></div></header>${nav}<main class="op-main"><div class="op-heading"><div><p class="op-eyebrow">${esc(state.school?.name || 'ArixSchool')}</p><h1>${esc(pageTitle)}</h1><p>${esc(pageSubtitle)}</p></div><div class="op-badges"><span class="op-badge">Live database</span><span class="op-badge soft">School-scoped records</span></div></div><div id="op-error" class="op-error" hidden></div>${content}</main><footer class="op-footer">ArixSchool · Live records are stored in your school's Supabase database.</footer></div>`;
    document.getElementById('op-signout')?.addEventListener('click', async () => { try { await auth('logout'); } catch {} state.user = null; state.school = null; renderLogin(); });
  }
  function renderLogin(message='') {
    root.innerHTML = `<main class="op-login"><section class="op-login-card"><div class="op-brand"><span class="op-mark">A</span><div><b>ArixSchool</b><small>School operations workspace</small></div></div><h1>Sign in to continue</h1><p>Use your ArixSchool login ID and password. Principals can also use their registered email address. Staff roles need to be created by the principal.</p>${message ? `<div class="op-error">${esc(message)}</div>` : ''}<form id="op-login-form"><label class="op-field"><span>Email or login ID</span><input name="identifier" autocomplete="username" required maxlength="254"></label><label class="op-field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required maxlength="128"></label><button class="op-btn" type="submit">Sign in securely</button></form><p class="op-muted">No sample users or demo records are created by this portal.</p></section></main>`;
    document.getElementById('op-login-form').addEventListener('submit', async e => {
      e.preventDefault(); const form = e.currentTarget; const button = form.querySelector('button'); button.disabled = true; button.textContent = 'Signing in…';
      try { await auth('login', { identifier: form.identifier.value.trim(), password: form.password.value }); await initialize(); }
      catch (error) { renderLogin(error.message || 'Sign-in failed.'); }
    });
  }
  async function initialize() {
    try {
      const result = await api('bootstrap');
      state.user = result.user; state.school = result.school;
      if (!canUse()) { renderNoAccess(); return; }
      if (pageMode === 'hub') { await loadStaff(); renderHub(); return; }
      try { state.lookups = await api('lookups'); } catch { state.lookups = { students:[], classes:[] }; }
      if (pageModule === 'documents') { await loadDocuments(); renderModule(); }
      else if (pageModule === 'family_services' && ['parent','student'].includes(state.user.role)) { await Promise.all([loadFamilyInvoices(), loadRecords()]); renderModule(); }
      else if (pageModule === 'finance') { await Promise.all([loadFees(), loadRecords()]); renderModule(); }
      else if (pageModule === 'library') { await Promise.all([loadLibrary(), loadRecords()]); renderModule(); }
      else { await loadRecords(); renderModule(); }
    } catch (error) {
      if (error.status === 401 || error.code === 'AUTH_REQUIRED') { renderLogin(); return; }
      if (error.code === 'MIGRATION_REQUIRED') { renderMigrationRequired(error.message); return; }
      root.innerHTML = `<main class="op-login"><section class="op-login-card"><h1>ArixSchool operations unavailable</h1><p>${esc(error.message)}</p><a class="op-btn" href="/school.html">Open existing school workspace</a></section></main>`;
    }
  }
  function renderMigrationRequired(message) {
    root.innerHTML = `<main class="op-login"><section class="op-login-card"><h1>Database migration required</h1><p>${esc(message || 'Apply the supplied migration in Supabase before using these modules.')}</p><p>File: <code>migrations/20261023_school_operations.sql</code></p><a class="op-btn op-light" href="/school.html">Return to existing workspace</a></section></main>`;
  }
  function renderNoAccess() {
    root.innerHTML = `<main class="op-login"><section class="op-login-card"><h1>This portal is not assigned to your role</h1><p>Your current role is <b>${esc(statusLabel(state.user?.role))}</b>. Ask the principal to assign the correct staff role. No data has been changed.</p><button id="op-back" class="op-btn op-light" type="button">Sign out</button></section></main>`;
    document.getElementById('op-back').onclick = async () => { try { await auth('logout'); } catch {} renderLogin(); };
  }
  async function loadStaff() { const result = await api('list_staff'); state.staff = result.staff || []; }
  async function loadRecords() { if (!MODULES[pageModule]) return; const result = await api('list_records', { module:pageModule }); state.records = result.records || []; }
  async function loadFees() {
    const [invoices, payments] = await Promise.all([api('list_invoices'), api('list_payments')]);
    state.invoices = invoices.invoices || []; state.payments = payments.payments || [];
  }
  async function loadFamilyInvoices() { const result = await api('list_invoices'); state.invoices = result.invoices || []; }
  async function loadLibrary() {
    const [books, loans] = await Promise.all([api('list_books'), api('list_loans')]);
    state.books = books.books || []; state.loans = loans.loans || [];
  }
  async function loadDocuments() { const result = await api('list_documents'); state.documents = result.documents || []; }
  function renderHub() {
    const counts = [
      ['Staff accounts', state.staff.length, 'Named staff roles, created without seeded users.'],
      ['Active staff', state.staff.filter(s => s.active).length, 'Inactive users cannot sign in.'],
      ['School modules', PORTALS.length - 1, 'Dedicated portals for the school operations checklist.']
    ];
    const content = `<section class="op-kpis">${counts.map(x => `<article class="op-card op-kpi"><span>${esc(x[0])}</span><strong>${esc(x[1])}</strong><small>${esc(x[2])}</small></article>`).join('')}</section><section class="op-panel"><div class="op-panel-head"><div><h2>Feature workspaces</h2><p>Open each role-specific portal. Each portal uses the signed-in school session and real server-side records.</p></div></div><div class="op-portal-grid">${PORTALS.filter(x => x[0] !== 'operations.html').map(x => `<a class="op-portal" href="/${esc(x[0])}"><span class="op-portal-icon">${esc(x[1].slice(0,1))}</span><strong>${esc(x[1])}</strong><small>${esc(x[2])}</small><span class="op-arrow">Open workspace →</span></a>`).join('')}</div></section><section class="op-panel"><div class="op-panel-head"><div><h2>Create staff account</h2><p>Credentials are generated server-side. The password is shown once and is never stored in plaintext.</p></div></div><form id="op-staff-form" class="op-form"><label class="op-field"><span>Full name</span><input name="fullName" required maxlength="120"></label><label class="op-field"><span>Staff role</span><select name="role" required>${opts(STAFF_ROLES, x => x[0], x => x[1])}</select></label><label class="op-field"><span>Work email (optional)</span><input name="email" type="email" maxlength="254"></label><div class="op-actions"><button class="op-btn" type="submit">Create staff login</button></div></form><div id="op-credentials"></div></section><section class="op-panel"><div class="op-panel-head"><div><h2>Staff accounts</h2><p>Deactivate access without deleting historical records.</p></div><button id="op-refresh-staff" class="op-btn op-light" type="button">Refresh</button></div><div class="op-table-wrap"><table class="op-table"><thead><tr><th>Name</th><th>Role</th><th>Login ID</th><th>Email</th><th>Status</th><th>Action</th></tr></thead><tbody id="op-staff-rows">${renderStaffRows()}</tbody></table></div></section>`;
    baseShell(content, 'School operations hub', 'Manage access and open the school’s operational workspaces.');
    document.getElementById('op-staff-form').addEventListener('submit', async e => {
      e.preventDefault(); clearError(); const form = e.currentTarget; const btn = form.querySelector('button[type="submit"]'); btn.disabled = true;
      try {
        const result = await api('create_staff', { fullName:form.fullName.value.trim(), role:form.role.value, email:form.email.value.trim() });
        const box = document.getElementById('op-credentials');
        box.innerHTML = `<div class="op-credentials"><h3>Save these credentials now</h3><p>The password will not be shown again.</p><div><span>Login ID</span><strong>${esc(result.credentials.loginId)}</strong></div><div><span>Temporary password</span><strong>${esc(result.credentials.password)}</strong></div><button class="op-btn op-light" id="op-copy-credentials" type="button">Copy credentials</button></div>`;
        document.getElementById('op-copy-credentials').onclick = async () => { const txt = `ArixSchool login ID: ${result.credentials.loginId}\nPassword: ${result.credentials.password}`; try { await navigator.clipboard.writeText(txt); notify('Credentials copied. Share them privately.','success'); } catch { notify('Clipboard blocked. Select and copy the credentials manually.','error'); } };
        form.reset(); await loadStaff(); document.getElementById('op-staff-rows').innerHTML = renderStaffRows(); bindStaffActions(); notify('Staff account created.','success');
      } catch (error) { showError(error); }
      finally { btn.disabled = false; }
    });
    document.getElementById('op-refresh-staff').onclick = async () => { try { await loadStaff(); document.getElementById('op-staff-rows').innerHTML = renderStaffRows(); bindStaffActions(); } catch (e) { showError(e); } };
    bindStaffActions();
  }
  function renderStaffRows() {
    return state.staff.length ? state.staff.map(s => `<tr><td><strong>${esc(s.full_name)}</strong></td><td>${esc(statusLabel(s.role))}</td><td><code>${esc(s.login_id)}</code></td><td>${esc(s.email || '—')}</td><td><span class="op-status ${s.active ? 'is-active' : 'is-off'}">${s.active ? 'Active' : 'Inactive'}</span></td><td><button class="op-btn op-small ${s.active ? 'op-danger' : 'op-light'}" data-staff-id="${esc(s.id)}" data-active="${s.active ? 'false' : 'true'}" type="button">${s.active ? 'Deactivate' : 'Activate'}</button></td></tr>`).join('') : '<tr><td colspan="6" class="op-empty">No staff logins have been created yet.</td></tr>';
  }
  function bindStaffActions() {
    document.querySelectorAll('[data-staff-id]').forEach(btn => btn.addEventListener('click', async () => {
      const active = btn.dataset.active === 'true'; const who = state.staff.find(x => x.id === btn.dataset.staffId);
      if (!who || !confirm(`${active ? 'Activate' : 'Deactivate'} ${who.full_name} (${who.login_id})?`)) return;
      try { await api('set_staff_active', { userId:who.id, active }); await loadStaff(); document.getElementById('op-staff-rows').innerHTML = renderStaffRows(); bindStaffActions(); notify(`Staff account ${active ? 'activated' : 'deactivated'}.`,'success'); }
      catch (error) { showError(error); }
    }));
  }
  function genericSection() {
    const content = `<section class="op-panel"><div class="op-panel-head"><div><h2>Operational records</h2><p>Create and manage actual records saved to the school database. A status update or archive is recorded in the history table.</p></div><div class="op-inline-actions"><button id="op-refresh-records" type="button" class="op-btn op-light">Refresh records</button><button id="op-export-records" type="button" class="op-btn op-light">Export CSV</button></div></div><form id="op-record-form" class="op-form"><input type="hidden" name="recordId"><input type="hidden" name="version"><label class="op-field"><span>Record type</span><select name="recordType" id="op-record-type">${typesForUser().map(x => `<option value="${esc(x[0])}">${esc(x[1])}</option>`).join('')}</select></label><label class="op-field"><span>Title / record name</span><input name="title" required maxlength="180"></label><label class="op-field"><span>Status</span><select name="status" ${['parent','student'].includes(state.user?.role) ? 'disabled' : ''}>${(['parent','student'].includes(state.user?.role) ? ['submitted'] : statusOptions).map(s => `<option value="${esc(s)}" ${s === (['parent','student'].includes(state.user?.role) ? 'submitted' : 'active') ? 'selected' : ''}>${esc(statusLabel(s))}</option>`).join('')}</select></label><div id="op-common-student"></div><div id="op-common-class"></div><div id="op-common-amount"></div><div id="op-common-date"></div><div id="op-common-reference"></div><div id="op-type-fields" class="op-form op-nested"></div><div class="op-actions"><button class="op-btn" type="submit">Save record</button><button class="op-btn op-light" id="op-reset-record" type="button">Clear form</button><span id="op-edit-note" class="op-muted"></span></div></form></section><section class="op-panel"><div class="op-panel-head"><div><h2>Records <span class="op-count">${state.records.length}</span></h2><p>Records shown are scoped to your school and your role.</p></div><input id="op-search" class="op-search" type="search" placeholder="Search records…" aria-label="Search records"></div><div class="op-table-wrap"><table class="op-table"><thead><tr><th>Record</th><th>Type</th><th>Student / class</th><th>Status</th><th>Amount</th><th>Date</th><th>Last updated</th><th>Actions</th></tr></thead><tbody id="op-record-rows">${renderRecordsRows()}</tbody></table></div></section>`;
    return content;
  }
  function commonFieldHtml(spec, editing={}) {
    const [, , hasStudent, hasClass, hasAmount, hasDate] = spec;
    document.getElementById('op-common-student').innerHTML = hasStudent ? `<label class="op-field"><span>Student (real roster)</span><select name="studentId">${opts(state.lookups.students, x => x.id, x => `${x.fullName}${x.rollNo ? ` · Roll ${x.rollNo}` : ''}`, (editing.related_student_id || (state.user?.role === 'student' ? state.user.id : '')))}</select></label>` : '';
    document.getElementById('op-common-class').innerHTML = hasClass ? `<label class="op-field"><span>Class / section</span><select name="classId">${opts(state.lookups.classes, x => x.id, x => `${x.name}${x.section ? ` · ${x.section}` : ''}`, editing.related_class_id)}</select></label>` : '';
    document.getElementById('op-common-amount').innerHTML = hasAmount ? `<label class="op-field"><span>Amount (INR)</span><input name="amount" type="number" min="0" step="0.01" value="${esc(editing.amount ?? '')}"></label>` : '';
    document.getElementById('op-common-date').innerHTML = hasDate ? `<label class="op-field"><span>Due / effective date</span><input name="dueDate" type="date" value="${esc(editing.due_date || '')}"></label>` : '';
    document.getElementById('op-common-reference').innerHTML = `<label class="op-field"><span>Reference code (optional)</span><input name="referenceCode" maxlength="100" value="${esc(editing.reference_code || '')}"></label>`;
    const payload = editing.payload || {};
    document.getElementById('op-type-fields').innerHTML = (spec[6] || []).map(field => fieldInput(field, payload[field[0]] ?? '')).join('');
  }
  function renderRecordsRows() {
    if (!state.records.length) return '<tr><td colspan="8" class="op-empty">No records exist in this module yet. Add a real record above to get started.</td></tr>';
    const canManage = !['parent','student'].includes(state.user?.role);
    return state.records.map(r => `<tr data-record-row="${esc(r.id)}"><td><strong>${esc(r.title)}</strong>${r.reference_code ? `<small>Ref: ${esc(r.reference_code)}</small>` : ''}</td><td>${esc(typeLabel(r.record_type))}</td><td>${r.related_student_id ? esc(studentLabel(r.related_student_id)) : '—'}${r.related_class_id ? `<small>${esc(classLabel(r.related_class_id))}</small>` : ''}</td><td><span class="op-status">${esc(statusLabel(r.status))}</span></td><td>${money(r.amount)}</td><td>${when(r.due_date)}</td><td>${dateLabel(r.updated_at || r.created_at)}</td><td class="op-actions-cell">${canManage ? `<button class="op-btn op-small op-light" data-edit-record="${esc(r.id)}" type="button">Edit</button><button class="op-btn op-small op-danger" data-archive-record="${esc(r.id)}" type="button">Archive</button>` : 'Submitted'}</td></tr>`).join('');
  }
  function renderModule() {
    const config = MODULES[pageModule];
    let content = '';
    if (pageModule === 'documents') content += documentsSection();
    else {
      if (pageModule === 'family_services' && ['parent','student'].includes(state.user?.role)) content += familyInvoicesSection();
      if (pageModule === 'finance') content += financeSection();
      if (pageModule === 'library') content += librarySection();
      content += genericSection();
    }
    baseShell(content, config.title, config.subtitle);
    if (pageModule === 'documents') { bindDocuments(); return; }
    document.getElementById('op-record-type')?.addEventListener('change', () => { state.editing = null; const form = document.getElementById('op-record-form'); form?.reset(); form?.querySelector('[name="recordId"]') && (form.querySelector('[name="recordId"]').value = ''); form?.querySelector('[name="version"]') && (form.querySelector('[name="version"]').value = ''); commonFieldHtml(typeSpec(document.getElementById('op-record-type').value)); });
    commonFieldHtml(typeSpec(document.getElementById('op-record-type').value));
    document.getElementById('op-record-form')?.addEventListener('submit', saveGenericRecord);
    document.getElementById('op-reset-record')?.addEventListener('click', () => { state.editing = null; const form = document.getElementById('op-record-form'); form.reset(); form.querySelector('[name="recordId"]').value = ''; form.querySelector('[name="version"]').value = ''; document.getElementById('op-edit-note').textContent = ''; commonFieldHtml(typeSpec(form.recordType.value)); });
    document.getElementById('op-refresh-records')?.addEventListener('click', async () => { try { await loadRecords(); renderModule(); } catch (e) { showError(e); } });
    document.getElementById('op-export-records')?.addEventListener('click', () => downloadCsv(`${pageModule}-records.csv`, ['id','module','record_type','title','status','student_id','class_id','amount','due_date','reference_code','payload_json','version','created_at','updated_at'], state.records.map(r => [r.id,r.module_key,r.record_type,r.title,r.status,r.related_student_id,r.related_class_id,r.amount,r.due_date,r.reference_code,JSON.stringify(r.payload || {}),r.version,r.created_at,r.updated_at])));
    document.getElementById('op-search')?.addEventListener('input', e => { const q = e.target.value.toLowerCase(); document.querySelectorAll('[data-record-row]').forEach(row => { row.hidden = !row.textContent.toLowerCase().includes(q); }); });
    bindRecordRows();
    if (pageModule === 'finance') bindFinance();
    if (pageModule === 'library') bindLibrary();
    if (pageModule === 'family_services' && ['parent','student'].includes(state.user?.role)) {
      document.getElementById('op-refresh-family-invoices')?.addEventListener('click', async()=>{try{await loadFamilyInvoices();renderModule();}catch(e){showError(e);}});
    }
  }
  function familyInvoicesSection() {
    const total = state.invoices.reduce((sum, inv)=>sum+Number(inv.outstanding_amount||0),0);
    const rows = state.invoices.length ? state.invoices.map(inv=>`<tr><td><strong>${esc(inv.invoice_no)}</strong><small>${esc(inv.student?.full_name||studentLabel(inv.student_id))}</small></td><td>${esc(inv.fee_head)}<small>${esc(inv.academic_year)}</small></td><td>${dateLabel(inv.due_date)}</td><td>${money(Number(inv.amount)-Number(inv.discount_amount))}</td><td>${money(inv.paid_amount)}</td><td><strong>${money(inv.outstanding_amount)}</strong></td><td><span class="op-status">${esc(statusLabel(inv.status))}</span>${(inv.payments||[]).length?`<small>${inv.payments.map(p=>`${statusLabel(p.status)} · ${money(p.amount)}${p.external_reference?` · Ref ${esc(p.external_reference)}`:''}`).join('<br>')}</small>`:''}</td></tr>`).join('') : '<tr><td colspan="7" class="op-empty">No fee invoices are currently linked to this account.</td></tr>';
    return `<section class="op-kpis"><article class="op-card op-kpi"><span>Linked invoices</span><strong>${state.invoices.length}</strong><small>Issued by the school finance team.</small></article><article class="op-card op-kpi"><span>Outstanding</span><strong>${money(total)}</strong><small>Only verified payments reduce the balance.</small></article></section><section class="op-panel"><div class="op-panel-head"><div><h2>Family fee ledger</h2><p>View school-issued invoices and recorded payments for your own student account or linked children. Contact the finance office to correct a payment record.</p></div><button class="op-btn op-light" id="op-refresh-family-invoices" type="button">Refresh fees</button></div><div class="op-table-wrap"><table class="op-table"><thead><tr><th>Invoice / student</th><th>Fee head / year</th><th>Due date</th><th>Net fee</th><th>Paid</th><th>Outstanding</th><th>Status / payments</th></tr></thead><tbody>${rows}</tbody></table></div><p class="op-muted">Online payment is not enabled in this deployment. Do not treat an uploaded screenshot or browser return as payment confirmation.</p></section>`;
  }
  async function saveGenericRecord(event) {
    event.preventDefault(); clearError(); const form = event.currentTarget; const btn = form.querySelector('button[type="submit"]'); btn.disabled = true;
    const spec = typeSpec(form.recordType.value); const payload = {};
    form.querySelectorAll('[data-payload-field]').forEach(input => { const val = input.value.trim(); if (val !== '') payload[input.dataset.payloadField] = input.type === 'number' ? Number(val) : val; });
    const data = { module:pageModule, recordType:form.recordType.value, title:form.elements.namedItem('title').value.trim(), status:form.status.value, payload };
    if (spec?.[2]) data.studentId = form.studentId?.value || '';
    if (spec?.[3]) data.classId = form.classId?.value || '';
    if (spec?.[4]) data.amount = form.amount?.value === '' ? null : Number(form.amount.value);
    if (spec?.[5]) data.dueDate = form.dueDate?.value || null;
    data.referenceCode = form.referenceCode?.value.trim() || '';
    try {
      if (form.recordId.value) {
        data.action = 'update_record'; data.recordId = form.recordId.value; data.version = Number(form.version.value);
      } else data.action = 'create_record';
      const result = await api(data.action, data);
      state.editing = null; await loadRecords(); renderModule();
      if (result.notifications && result.notifications.ok === false) notify(result.notifications.message || 'Saved, but notification delivery failed.','error');
      else notify(data.action === 'create_record' ? 'Record saved to the live school database.' : 'Record updated.','success');
    } catch (error) { showError(error); }
    finally { btn.disabled = false; }
  }
  function bindRecordRows() {
    document.querySelectorAll('[data-edit-record]').forEach(btn => btn.onclick = () => {
      const record = state.records.find(x => x.id === btn.dataset.editRecord); if (!record) return;
      const form = document.getElementById('op-record-form'); const spec = typeSpec(record.record_type); if (!form || !spec) return;
      state.editing = record; form.recordType.value = record.record_type; form.elements.namedItem('title').value = record.title; form.status.value = record.status;
      form.recordId.value = record.id; form.version.value = record.version; if (form.referenceCode) form.referenceCode.value = record.reference_code || '';
      commonFieldHtml(spec, record); form.querySelector('button[type="submit"]').textContent = 'Save changes'; document.getElementById('op-edit-note').textContent = `Editing version ${record.version}. Concurrent edits are protected.`;
      form.scrollIntoView({ behavior:'smooth', block:'start' });
    });
    document.querySelectorAll('[data-archive-record]').forEach(btn => btn.onclick = async () => {
      const record = state.records.find(x => x.id === btn.dataset.archiveRecord); if (!record || !confirm(`Archive "${record.title}"? The record will be retained in history; it will not be permanently deleted.`)) return;
      try { await api('archive_record', { module:pageModule, recordId:record.id }); await loadRecords(); renderModule(); notify('Record archived and retained in the audit history.','success'); }
      catch (error) { showError(error); }
    });
  }
  function financeSection() {
    const students = state.lookups.students || [];
    return `<section class="op-kpis"><article class="op-card op-kpi"><span>Invoices</span><strong>${state.invoices.length}</strong><small>Issued to real student accounts.</small></article><article class="op-card op-kpi"><span>Outstanding balance</span><strong>${money(state.invoices.reduce((a,x)=>a+Number(x.outstanding_amount||0),0))}</strong><small>Discounts and verified payments applied.</small></article><article class="op-card op-kpi"><span>Pending verification</span><strong>${state.payments.filter(x=>x.status==='pending_verification').length}</strong><small>These payments do not count as paid.</small></article></section><section class="op-panel"><div class="op-panel-head"><div><h2>Create fee invoice</h2><p>Invoices are attached to a real student account and stored in the finance ledger.</p></div></div><form id="op-invoice-form" class="op-form"><label class="op-field"><span>Student</span><select name="studentId" required>${opts(students, x=>x.id, x=>`${x.fullName}${x.rollNo?` · Roll ${x.rollNo}`:''}`)}</select></label><label class="op-field"><span>Academic year</span><input name="academicYear" required maxlength="40" placeholder="e.g. 2026–27"></label><label class="op-field"><span>Fee head</span><input name="feeHead" required maxlength="100" placeholder="Tuition / transport / examination"></label><label class="op-field"><span>Amount (INR)</span><input name="amount" required type="number" min="0.01" step="0.01"></label><label class="op-field"><span>Approved discount (INR)</span><input name="discountAmount" type="number" min="0" step="0.01" value="0"></label><label class="op-field"><span>Due date</span><input name="dueDate" required type="date"></label><label class="op-field op-wide"><span>Notes</span><textarea name="notes" maxlength="2000" rows="2"></textarea></label><div class="op-actions"><button class="op-btn" type="submit">Create invoice</button></div></form></section><section class="op-panel"><div class="op-panel-head"><div><h2>Invoice ledger</h2><p>Outstanding balances are calculated from verified payments only.</p></div><button id="op-refresh-fees" class="op-btn op-light" type="button">Refresh</button></div><div class="op-table-wrap"><table class="op-table"><thead><tr><th>Invoice / student</th><th>Fee head / year</th><th>Due date</th><th>Amount</th><th>Paid</th><th>Outstanding</th><th>Status</th><th>Actions</th></tr></thead><tbody id="op-invoice-rows">${renderInvoiceRows()}</tbody></table></div></section><section class="op-panel"><div class="op-panel-head"><div><h2>Record offline payment</h2><p>New payment entries start as pending verification. A verified amount changes the invoice balance atomically.</p></div></div><form id="op-payment-form" class="op-form"><input type="hidden" name="idempotencyKey"><label class="op-field"><span>Invoice</span><select name="invoiceId" required>${opts(state.invoices.filter(x=>x.status!=='cancelled'), x=>x.id, x=>`${x.invoice_no} · ${x.student?.full_name||studentLabel(x.student_id)} · due ${money(x.outstanding_amount)}`)}</select></label><label class="op-field"><span>Amount received (INR)</span><input name="amount" required type="number" min="0.01" step="0.01"></label><label class="op-field"><span>Payment method</span><select name="method" required><option value="cash">Cash</option><option value="cheque">Cheque</option><option value="bank_transfer">Bank transfer</option><option value="demand_draft">Demand draft</option><option value="other">Other offline method</option></select></label><label class="op-field"><span>Receipt / transaction reference</span><input name="externalReference" maxlength="120"></label><div class="op-actions"><button class="op-btn" type="submit">Save pending payment</button></div><p class="op-muted op-wide">Online charges are not simulated. Online collection stays disabled until a real payment provider and verified webhook are configured.</p></form></section><section class="op-panel"><div class="op-panel-head"><div><h2>Payment verification</h2><p>Verify only after checking the actual cash, cheque, bank statement, or receipt.</p></div></div><div class="op-table-wrap"><table class="op-table"><thead><tr><th>Payment</th><th>Student / invoice</th><th>Method / reference</th><th>Amount</th><th>Status</th><th>Action</th></tr></thead><tbody id="op-payment-rows">${renderPaymentRows()}</tbody></table></div></section>`;
  }
  function documentStudentOptions() {
    const role = state.user?.role;
    if (role === 'student') return `<input type="hidden" name="studentId" value="${esc(state.user.id)}"><p class="op-muted">This file will be linked to your student record.</p>`;
    if (!state.lookups.students?.length) return ['parent'].includes(role) ? '<p class="op-muted">No linked students are available for this account.</p>' : '';
    return `<label class="op-field op-wide"><span>Link to student (required for family records)</span><select name="studentId" ${role==='parent'?'required':''}>${opts(state.lookups.students,x=>x.id,x=>`${x.fullName}${x.rollNo?` · Roll ${x.rollNo}`:''}`)}</select></label>`;
  }
  function renderDocumentRows() {
    if (!state.documents.length) return '<tr><td colspan="6" class="op-empty">No documents are stored for this account. Upload the first genuine school file to begin.</td></tr>';
    return state.documents.map(d=>`<tr><td><strong>${esc(d.original_name)}</strong><small>${(Number(d.size_bytes)/1024).toFixed(1)} KB · ${esc(d.content_type)}</small></td><td>${esc(DOC_CATEGORIES[d.category]||d.category)}</td><td>${d.related_student_id?esc(studentLabel(d.related_student_id)):'—'}</td><td>${dateLabel(d.created_at)}</td><td><span class="op-status">Private</span></td><td class="op-actions-cell"><button class="op-btn op-small op-light" data-document-download="${esc(d.id)}" type="button">Download</button>${state.user?.role==='principal'||d.uploaded_by===state.user?.id?` <button class="op-btn op-small op-danger" data-document-archive="${esc(d.id)}" type="button">Archive</button>`:''}</td></tr>`).join('');
  }
  function documentsSection() {
    const cats = DOC_ROLE_CATEGORIES[state.user?.role] || [];
    const mimeAccept = '.pdf,.jpg,.jpeg,.png,.txt,.csv,.docx,.xlsx';
    return `<section class="op-kpis"><article class="op-card op-kpi"><span>Available documents</span><strong>${state.documents.length}</strong><small>Metadata from the school's live private storage registry.</small></article><article class="op-card op-kpi"><span>Storage model</span><strong>Private</strong><small>Downloads use short-lived signed URLs; public file URLs are not stored.</small></article><article class="op-card op-kpi"><span>Upload limit</span><strong>2 MB</strong><small>PDF, JPG, PNG, TXT, CSV, DOCX, XLSX.</small></article></section><section class="op-panel"><div class="op-panel-head"><div><h2>Upload a real document</h2><p>Choose a permitted category. The file bytes are uploaded into the private Supabase Storage bucket.</p></div></div><form id="op-document-form" class="op-form"><label class="op-field"><span>Category</span><select name="category" required>${cats.map(c=>`<option value="${esc(c)}">${esc(DOC_CATEGORIES[c]||c)}</option>`).join('')}</select></label><label class="op-field"><span>File</span><input type="file" name="file" accept="${mimeAccept}" required></label>${documentStudentOptions()}<div class="op-actions"><button class="op-btn" type="submit">Upload document</button><span class="op-muted">No sample files are included.</span></div></form></section><section class="op-panel"><div class="op-panel-head"><div><h2>Document register</h2><p>Access is checked against your role, school, linked family members, and teacher assignments.</p></div><button class="op-btn op-light" id="op-refresh-documents" type="button">Refresh</button></div><div class="op-table-wrap"><table class="op-table"><thead><tr><th>File</th><th>Category</th><th>Student</th><th>Uploaded</th><th>Access</th><th>Actions</th></tr></thead><tbody id="op-document-rows">${renderDocumentRows()}</tbody></table></div></section>`;
  }
  function bindDocuments() {
    document.getElementById('op-document-form')?.addEventListener('submit', async event => {
      event.preventDefault(); clearError(); const form=event.currentTarget; const button=form.querySelector('button[type="submit"]'); const file=form.file.files?.[0];
      if (!file) { showError(new Error('Choose a file to upload.')); return; }
      if (file.size < 1 || file.size > 2*1024*1024) { showError(new Error('Choose a non-empty file no larger than 2 MB.')); return; }
      const ext=file.name.toLowerCase().split('.').pop(); const extensionMime={pdf:'application/pdf',jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',txt:'text/plain',csv:'text/csv',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}; const allowedMimes=new Set(Object.values(extensionMime)); const mime=allowedMimes.has(file.type)?file.type:(extensionMime[ext]||'');
      if (!mime) { showError(new Error('The file type is not supported.')); return; }
      button.disabled=true; button.textContent='Uploading…';
      try {
        const encoded=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(new Error('Could not read this file from your device.'));reader.onload=()=>resolve(String(reader.result));reader.readAsDataURL(file);});
        const data={fileName:file.name,contentType:mime,fileBase64:encoded,category:form.category.value};
        const sid=form.elements.namedItem('studentId')?.value; if (sid) data.studentId=sid;
        await api('upload_document',data); await loadDocuments(); renderModule(); notify('Document bytes and metadata saved to private school storage.','success');
      } catch(error) { showError(error); } finally { button.disabled=false; button.textContent='Upload document'; }
    });
    document.getElementById('op-refresh-documents')?.addEventListener('click',async()=>{try{await loadDocuments();renderModule();}catch(e){showError(e);}});
    document.querySelectorAll('[data-document-download]').forEach(button=>button.addEventListener('click',async()=>{try{button.disabled=true;const result=await api('download_document',{documentId:button.dataset.documentDownload});const win=window.open(result.url,'_blank','noopener,noreferrer');if(!win) location.href=result.url;}catch(e){showError(e);}finally{button.disabled=false;}}));
    document.querySelectorAll('[data-document-archive]').forEach(button=>button.addEventListener('click',async()=>{const doc=state.documents.find(x=>x.id===button.dataset.documentArchive);if(!doc||!confirm(`Archive "${doc.original_name}"? This removes it from the active register but keeps the stored bytes for recovery.`))return;try{await api('archive_document',{documentId:doc.id});await loadDocuments();renderModule();notify('Document archived.','success');}catch(e){showError(e);}}));
  }

  function renderInvoiceRows() {
    if (!state.invoices.length) return '<tr><td colspan="8" class="op-empty">No invoices have been created yet. Invoices from actual students will appear here.</td></tr>';
    return state.invoices.map(i => `<tr><td><strong>${esc(i.invoice_no)}</strong><small>${esc(i.student?.full_name || studentLabel(i.student_id))} · ${esc(i.student?.login_id || '')}</small></td><td>${esc(i.fee_head)}<small>${esc(i.academic_year)}</small></td><td>${dateLabel(i.due_date)}</td><td>${money(i.amount - i.discount_amount)}</td><td>${money(i.paid_amount)}</td><td><strong>${money(i.outstanding_amount)}</strong></td><td><span class="op-status">${esc(statusLabel(i.status))}</span></td><td class="op-actions-cell">${i.status !== 'cancelled' && i.outstanding_amount > 0 ? `<button class="op-btn op-small op-light" data-pay-invoice="${esc(i.id)}" type="button">Record payment</button>` : ''}${i.status==='open' ? ` <button class="op-btn op-small op-danger" data-cancel-invoice="${esc(i.id)}" type="button">Cancel</button>` : ''}</td></tr>`).join('');
  }
  function renderPaymentRows() {
    if (!state.payments.length) return '<tr><td colspan="6" class="op-empty">No payment entries yet.</td></tr>';
    return state.payments.map(p => `<tr><td><code>${esc(p.id.slice(0,8).toUpperCase())}</code><small>${dateLabel(p.created_at)}</small></td><td>${esc(p.student?.full_name || studentLabel(p.student_id))}<small>${esc(p.invoice?.invoice_no || p.invoice_id)}</small></td><td>${esc(statusLabel(p.method))}<small>${esc(p.external_reference || 'No reference supplied')}</small></td><td>${money(p.amount)}</td><td><span class="op-status">${esc(statusLabel(p.status))}</span></td><td class="op-actions-cell">${p.status === 'pending_verification' ? `<button class="op-btn op-small" data-verify-payment="${esc(p.id)}" type="button">Verify</button><button class="op-btn op-small op-danger" data-reject-payment="${esc(p.id)}" type="button">Reject</button>` : '—'}</td></tr>`).join('');
  }
  function bindFinance() {
    document.getElementById('op-invoice-form')?.addEventListener('submit', async e => {
      e.preventDefault(); clearError(); const form=e.currentTarget; const btn=form.querySelector('button[type="submit"]'); btn.disabled=true;
      try { const r=await api('create_invoice',{studentId:form.studentId.value,academicYear:form.academicYear.value.trim(),feeHead:form.feeHead.value.trim(),amount:Number(form.amount.value),discountAmount:Number(form.discountAmount.value||0),dueDate:form.dueDate.value,notes:form.notes.value.trim()}); form.reset(); await loadFees(); renderModule(); notify(`Invoice ${r.invoice.invoice_no} created.`,'success'); }
      catch(error){showError(error);} finally{btn.disabled=false;}
    });
    document.getElementById('op-payment-form')?.addEventListener('submit', async e => {
      e.preventDefault(); clearError(); const form=e.currentTarget; const btn=form.querySelector('button[type="submit"]'); btn.disabled=true;
      const idempotencyField=form.elements.namedItem('idempotencyKey');
      if (!idempotencyField.value) idempotencyField.value=crypto.randomUUID();
      try { const r=await api('create_payment',{invoiceId:form.invoiceId.value,amount:Number(form.amount.value),method:form.elements.namedItem('method').value,externalReference:form.externalReference.value.trim(),idempotencyKey:idempotencyField.value}); form.reset(); await loadFees(); renderModule(); notify(r.message || (r.duplicateRequest?'This payment request was already saved; showing the existing record.':'Payment saved pending verification.'),'success'); }
      catch(error){showError(error);} finally{btn.disabled=false;}
    });
    document.getElementById('op-refresh-fees')?.addEventListener('click', async()=>{try{await loadFees();renderModule();}catch(e){showError(e);}});
    document.querySelectorAll('[data-pay-invoice]').forEach(btn=>btn.onclick=()=>{const invoice=state.invoices.find(x=>x.id===btn.dataset.payInvoice);const form=document.getElementById('op-payment-form');if(!invoice||!form)return;form.invoiceId.value=invoice.id;form.amount.value=invoice.outstanding_amount;form.scrollIntoView({behavior:'smooth',block:'center'});});
    document.querySelectorAll('[data-cancel-invoice]').forEach(btn=>btn.onclick=async()=>{const inv=state.invoices.find(x=>x.id===btn.dataset.cancelInvoice);if(!inv||!confirm(`Cancel invoice ${inv.invoice_no}? This cannot be undone.`))return;try{await api('cancel_invoice',{invoiceId:inv.id});await loadFees();renderModule();notify('Invoice cancelled.','success');}catch(e){showError(e);}});
    document.querySelectorAll('[data-verify-payment]').forEach(btn=>btn.onclick=async()=>{if(!confirm('Confirm you independently verified the actual payment? This updates the invoice balance.'))return;try{await api('verify_payment',{paymentId:btn.dataset.verifyPayment});await loadFees();renderModule();notify('Payment verified.','success');}catch(e){showError(e);}});
    document.querySelectorAll('[data-reject-payment]').forEach(btn=>btn.onclick=async()=>{if(!confirm('Reject this pending payment record?'))return;try{await api('reject_payment',{paymentId:btn.dataset.rejectPayment});await loadFees();renderModule();notify('Payment rejected.','success');}catch(e){showError(e);}});
  }
  function librarySection() {
    return `<section class="op-kpis"><article class="op-card op-kpi"><span>Catalogue titles</span><strong>${state.books.length}</strong><small>Actual books registered by staff.</small></article><article class="op-card op-kpi"><span>Available copies</span><strong>${state.books.reduce((a,b)=>a+Number(b.available_copies),0)}</strong><small>Adjusted by atomic issue/return actions.</small></article><article class="op-card op-kpi"><span>Books currently issued</span><strong>${state.loans.filter(x=>x.status==='issued').length}</strong><small>Overdue loans are flagged below.</small></article></section><section class="op-panel"><div class="op-panel-head"><div><h2>Add catalogue item</h2><p>Save actual library holdings; there is no preloaded sample catalogue.</p></div></div><form id="op-book-form" class="op-form"><label class="op-field"><span>Title</span><input name="title" required maxlength="180"></label><label class="op-field"><span>Author</span><input name="author" maxlength="180"></label><label class="op-field"><span>ISBN (optional)</span><input name="isbn" maxlength="32"></label><label class="op-field"><span>Category</span><input name="category" maxlength="100"></label><label class="op-field"><span>Total copies</span><input name="totalCopies" type="number" min="0" step="1" required></label><label class="op-field"><span>Shelf / location</span><input name="shelfLocation" maxlength="100"></label><div class="op-actions"><button class="op-btn" type="submit">Add book</button></div></form></section><section class="op-panel"><div class="op-panel-head"><div><h2>Catalogue</h2><p>Available copies are held in the database and changed transactionally when loans are issued or returned.</p></div><button class="op-btn op-light" id="op-refresh-library" type="button">Refresh</button></div><div class="op-table-wrap"><table class="op-table"><thead><tr><th>Title / ISBN</th><th>Author / category</th><th>Stock</th><th>Shelf</th><th>Status</th><th>Action</th></tr></thead><tbody id="op-book-rows">${renderBooks()}</tbody></table></div></section><section class="op-panel"><div class="op-panel-head"><div><h2>Issue a book</h2><p>Only active students in this school are selectable.</p></div></div><form id="op-issue-form" class="op-form"><label class="op-field"><span>Book</span><select name="bookId" required>${opts(state.books.filter(b=>b.status==='active'&&b.available_copies>0),b=>b.id,b=>`${b.title} · ${b.available_copies} available`)}</select></label><label class="op-field"><span>Student</span><select name="studentId" required>${opts(state.lookups.students,s=>s.id,s=>`${s.fullName}${s.rollNo?` · Roll ${s.rollNo}`:''}`)}</select></label><label class="op-field"><span>Due date</span><input name="dueDate" type="date" required></label><div class="op-actions"><button class="op-btn" type="submit">Issue book</button></div></form></section><section class="op-panel"><div class="op-panel-head"><div><h2>Circulation ledger</h2><p>Issued and returned book movements.</p></div></div><div class="op-table-wrap"><table class="op-table"><thead><tr><th>Book / student</th><th>Issue date</th><th>Due date</th><th>Return date</th><th>Status</th><th>Action</th></tr></thead><tbody id="op-loan-rows">${renderLoans()}</tbody></table></div></section>`;
  }
  function renderBooks() {
    if (!state.books.length) return '<tr><td colspan="6" class="op-empty">The catalogue is empty. Add books actually held by the school.</td></tr>';
    return state.books.map(b=>`<tr><td><strong>${esc(b.title)}</strong><small>${esc(b.isbn || 'No ISBN')}</small></td><td>${esc(b.author || '—')}<small>${esc(b.category || '—')}</small></td><td><strong>${b.available_copies}</strong> / ${b.total_copies}</td><td>${esc(b.shelf_location || '—')}</td><td><span class="op-status">${esc(statusLabel(b.status))}</span></td><td>${b.status==='active'?`<button class="op-btn op-small op-danger" data-book-status="${esc(b.id)}" data-next-status="inactive" type="button">Deactivate</button>`:`<button class="op-btn op-small op-light" data-book-status="${esc(b.id)}" data-next-status="active" type="button">Activate</button>`}</td></tr>`).join('');
  }
  function renderLoans() {
    if (!state.loans.length) return '<tr><td colspan="6" class="op-empty">No circulation records exist yet.</td></tr>';
    return state.loans.map(l=>`<tr><td><strong>${esc(l.book?.title || 'Book')}</strong><small>${esc(l.student?.full_name || studentLabel(l.student_id))}</small></td><td>${dateLabel(l.issue_date)}</td><td>${dateLabel(l.due_date)}${l.overdue?'<small class="op-overdue">Overdue</small>':''}</td><td>${dateLabel(l.return_date)}</td><td><span class="op-status">${esc(statusLabel(l.status))}</span></td><td>${l.status==='issued'?`<button class="op-btn op-small" data-return-loan="${esc(l.id)}" type="button">Mark returned</button>`:'—'}</td></tr>`).join('');
  }
  function bindLibrary() {
    document.getElementById('op-book-form')?.addEventListener('submit',async e=>{e.preventDefault();clearError();const f=e.currentTarget,b=f.querySelector('button[type="submit"]');b.disabled=true;try{await api('create_book',{title:f.elements.namedItem('title').value.trim(),author:f.author.value.trim(),isbn:f.isbn.value.trim(),category:f.category.value.trim(),totalCopies:Number(f.totalCopies.value),shelfLocation:f.shelfLocation.value.trim()});f.reset();await loadLibrary();await loadRecords();renderModule();notify('Book added to the live catalogue.','success');}catch(err){showError(err);}finally{b.disabled=false;}});
    document.getElementById('op-issue-form')?.addEventListener('submit',async e=>{e.preventDefault();clearError();const f=e.currentTarget,b=f.querySelector('button[type="submit"]');b.disabled=true;try{await api('issue_book',{bookId:f.bookId.value,studentId:f.studentId.value,dueDate:f.dueDate.value});f.reset();await loadLibrary();renderModule();notify('Book issued. Available stock was updated atomically.','success');}catch(err){showError(err);}finally{b.disabled=false;}});
    document.getElementById('op-refresh-library')?.addEventListener('click',async()=>{try{await loadLibrary();await loadRecords();renderModule();}catch(e){showError(e);}});
    document.querySelectorAll('[data-return-loan]').forEach(btn=>btn.onclick=async()=>{if(!confirm('Confirm the physical book has been returned?'))return;try{await api('return_book',{loanId:btn.dataset.returnLoan});await loadLibrary();renderModule();notify('Book returned; stock updated.','success');}catch(e){showError(e);}});
    document.querySelectorAll('[data-book-status]').forEach(btn=>btn.onclick=async()=>{try{await api('update_book_status',{bookId:btn.dataset.bookStatus,status:btn.dataset.nextStatus});await loadLibrary();renderModule();notify('Book status updated.','success');}catch(e){showError(e);}});
  }
  async function start() {
    if (!pageModule && pageMode !== 'hub') { root.textContent = 'No school module was selected.'; return; }
    if (pageModule && !MODULES[pageModule]) { root.textContent = 'This school module is not configured.'; return; }
    try { await initialize(); }
    catch (error) { renderLogin(error.message); }
  }
  start();
})();
