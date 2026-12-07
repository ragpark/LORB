/**
 * Google Classroom, in the teacher workspace.
 *
 * One panel on a class, in the order the work actually happens: connect Google, choose the course,
 * match the roster, then assign. Each step is only offered once the one before it is done, because
 * every one of them fails in a way that is hard to read if taken out of order — assigning without a
 * course link is a 404 about a link the teacher never knew they needed.
 *
 * Two things are said plainly on the page rather than left for a teacher to discover. The link
 * posted into their course is an ordinary activity address with no sign-in built into it, so
 * learners sign in themselves; and the roster match is theirs to confirm, because a wrong match puts
 * one learner's mark on another's work.
 */
import {useEffect,useState} from 'react';
import {adminRequest} from './admin-api.js';
import {ApiProblem} from './api.js';
import type {Config} from './config.js';
import type {ClassLearner} from './admin.js';

export interface Connection{
 configured:boolean;connected:boolean;connected_at?:string;
 granted_scopes:string[];requested_scopes:string[];missing_scopes?:string[];unreadable?:boolean;
}
export interface CourseOption{google_course_id:string;name:string;section?:string;linked_class_id?:string}
export interface CourseLink{
 linked:boolean;configured:boolean;course_link_id?:string;google_course_id?:string;
 google_course_name?:string;linked_at?:string;mapped_count?:number;learner_count?:number;
}
export interface RosterStudent{
 google_student_id:string;full_name:string;email?:string;
 mapped_learner_ref:string|null;suggested_learner_ref:string|null;
}
export interface AssignableObject{object_id:string;title?:string;status:string}

/** Short, human sentences for the failures a teacher can actually act on. */
const MESSAGES:Record<string,string>={
 CLASSROOM_NOT_CONFIGURED:'Google Classroom is not set up on this deployment. Your administrator has to configure it.',
 CLASSROOM_NOT_CONNECTED:'Connect Google Classroom first.',
 CLASSROOM_REAUTHORISATION_REQUIRED:'Google has stopped accepting the earlier permission. Connect again.',
 CLASSROOM_CREDENTIAL_UNREADABLE:'This deployment can no longer read the stored Google permission. Connect again.',
 CLASSROOM_SCOPE_NOT_GRANTED:'Google did not grant one of the permissions this needs. Connect again and accept all of them.',
 CLASSROOM_COURSE_NOT_FOUND:'That course is not one you teach in Google Classroom.',
 CLASSROOM_COURSE_ALREADY_LINKED:'That course is already linked to another class.',
 CLASSROOM_CLASS_ALREADY_LINKED:'This class is already linked to a course. Unlink it first.',
 CLASSROOM_COURSE_LINK_NOT_FOUND:'This class is not linked to a Google Classroom course.',
 CLASSROOM_ROSTER_MAP_INVALID:'One of those matches names a learner who is not in this class.',
 CLASSROOM_ROSTER_NOT_MAPPED:'Match the Google Classroom roster to this class before writing marks back.',
 CLASSROOM_COURSEWORK_UNGRADED:'This assignment was created without a points total, so there is nothing for a mark to be out of.',
 CLASSROOM_UPSTREAM_FAILED:'Google Classroom could not complete that request. Try again shortly.',
 CLASS_EMPTY:'Add at least one learner to this class first.',
};
const say=(error:unknown):string=>
 error instanceof ApiProblem?(MESSAGES[error.code]??'That did not work. Please try again.'):'That did not work. Please try again.';

const when=(iso?:string):string=>{
 if(!iso)return '';
 const at=new Date(iso);
 return Number.isNaN(at.getTime())?iso:at.toLocaleDateString(undefined,{day:'numeric',month:'short',year:'numeric'});
};

export function ClassroomPanel({config,classId,learners,objects}:{
 config:Config;classId:string;learners:ClassLearner[];objects:AssignableObject[];
}){
 const [connection,setConnection]=useState<Connection>();
 const [link,setLink]=useState<CourseLink>();
 const [courses,setCourses]=useState<CourseOption[]>();
 const [roster,setRoster]=useState<RosterStudent[]>();
 /** Google student id to the learner_ref the teacher has chosen for them. */
 const [matches,setMatches]=useState<Record<string,string>>({});
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 const [notice,setNotice]=useState('');

 const load=async()=>{
  try{
   setConnection(await adminRequest<Connection>(config,'classroom/connection'));
   setLink(await adminRequest<CourseLink>(config,`classes/${classId}/classroom-link`));
  }catch(e){setError(say(e))}
 };
 useEffect(()=>{setCourses(undefined);setRoster(undefined);setMatches({});setError('');setNotice('');void load()},[classId]);

 /**
  * Consent happens in a popup, and the callback page posts back when it is done.
  *
  * The message is only a prompt to re-read the connection from this platform's own API — never
  * evidence that anything was granted — so a forged message from another window achieves nothing
  * beyond an extra fetch.
  */
 const connect=async()=>{
  setBusy(true);setError('');setNotice('');
  try{
   const started=await adminRequest<{authorization_url:string}>(config,'classroom/oauth/start',{method:'POST',body:'{}'});
   const popup=window.open(started.authorization_url,'lorb-classroom-consent','width=520,height=680');
   if(!popup){setError('Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.');return}
   await new Promise<void>(resolve=>{
    const done=(event:MessageEvent)=>{
     if((event.data as{lorb?:string}|null)?.lorb!=='classroom-connected')return;
     window.removeEventListener('message',done);resolve();
    };
    window.addEventListener('message',done);
    // A teacher who closes the window instead of finishing would otherwise leave this hanging.
    const poll=setInterval(()=>{if(popup.closed){clearInterval(poll);window.removeEventListener('message',done);resolve()}},500);
   });
   await load();
  }catch(e){setError(say(e))}finally{setBusy(false)}
 };

 const disconnect=async()=>{
  setBusy(true);setError('');
  try{
   const result=await adminRequest<{revoked_at_google:boolean}>(config,'classroom/connection',{method:'DELETE'});
   setNotice(result.revoked_at_google
    ?'Disconnected, and the permission was withdrawn at Google.'
    :'Disconnected here. Google could not be reached to withdraw the permission, so check your Google account\'s third-party access.');
   setCourses(undefined);setRoster(undefined);
   await load();
  }catch(e){setError(say(e))}finally{setBusy(false)}
 };

 const pickCourse=async()=>{
  setBusy(true);setError('');
  try{setCourses((await adminRequest<{items:CourseOption[]}>(config,'classroom/courses')).items)}
  catch(e){setError(say(e))}finally{setBusy(false)}
 };

 const linkCourse=async(googleCourseId:string)=>{
  setBusy(true);setError('');setNotice('');
  try{
   await adminRequest(config,'classroom/course-links',{method:'POST',body:JSON.stringify({class_id:classId,google_course_id:googleCourseId})});
   setCourses(undefined);
   await load();
  }catch(e){setError(say(e))}finally{setBusy(false)}
 };

 const unlinkCourse=async()=>{
  if(!link?.course_link_id)return;
  setBusy(true);setError('');
  try{
   await adminRequest(config,`classroom/course-links/${link.course_link_id}`,{method:'DELETE'});
   setNotice('This class is no longer linked. Work already posted to the course stays there — it is yours, not this platform\'s.');
   setRoster(undefined);setMatches({});
   await load();
  }catch(e){setError(say(e))}finally{setBusy(false)}
 };

 const loadRoster=async()=>{
  if(!link?.course_link_id)return;
  setBusy(true);setError('');
  try{
   const result=await adminRequest<{google_students:RosterStudent[]}>(config,`classroom/course-links/${link.course_link_id}/roster`);
   setRoster(result.google_students);
   // Starts from what is already stored, then what the platform proposes. Either way the teacher is
   // looking at it before anything is saved.
   setMatches(Object.fromEntries(result.google_students
    .map(student=>[student.google_student_id,student.mapped_learner_ref??student.suggested_learner_ref??''])
    .filter(([,ref])=>ref)));
  }catch(e){setError(say(e))}finally{setBusy(false)}
 };

 const saveMatches=async()=>{
  if(!link?.course_link_id)return;
  const chosen=Object.entries(matches).filter(([,ref])=>ref);
  if(chosen.length===0){setError('Choose at least one match, or there is nothing to save.');return}
  setBusy(true);setError('');setNotice('');
  try{
   await adminRequest(config,`classroom/course-links/${link.course_link_id}/roster`,{
    method:'PUT',
    body:JSON.stringify({matches:chosen.map(([google_student_id,learner_ref])=>({google_student_id,learner_ref}))}),
   });
   setNotice(`Saved ${chosen.length} ${chosen.length===1?'match':'matches'}.`);
   await load();
  }catch(e){setError(say(e))}finally{setBusy(false)}
 };

 const assign=async(form:HTMLFormElement)=>{
  const data=new FormData(form);
  const objectId=String(data.get('object_id')??'');
  const rawPoints=String(data.get('max_points')??'').trim();
  if(!objectId){setError('Choose an activity to assign.');return}
  setBusy(true);setError('');setNotice('');
  try{
   const result=await adminRequest<{google_coursework_id:string;classroom_link?:string;learner_count:number}>(
    config,`classes/${classId}/classroom-assignments`,
    {method:'POST',body:JSON.stringify({object_id:objectId,...(rawPoints?{max_points:Number(rawPoints)}:{})})},
   );
   setNotice(`Posted to ${link?.google_course_name??'the course'} for ${result.learner_count} ${result.learner_count===1?'learner':'learners'}.`
    +(rawPoints?'':' It was posted without a points total, so marks cannot be written back to it.'));
   form.reset();
  }catch(e){setError(say(e))}finally{setBusy(false)}
 };

 if(!connection)return <div className="teacher-tab-panel"><p className="empty">Loading…</p></div>;

 if(!connection.configured)return <div className="teacher-tab-panel">
  <p className="notice">{MESSAGES.CLASSROOM_NOT_CONFIGURED}</p>
 </div>;

 const matched=link?.mapped_count??0;
 const total=link?.learner_count??learners.length;
 const assignable=objects.filter(object=>object.status==='PUBLISHED');

 return <div className="teacher-tab-panel classroom-panel">
  {error&&<p className="problem" role="alert">{error}</p>}
  {notice&&<p className="notice" role="status">{notice}</p>}

  <section>
   <h3>Google account</h3>
   {connection.connected?<>
    <p>
     Connected{connection.connected_at?<> on {when(connection.connected_at)}</>:null}.
     {connection.unreadable?' This deployment can no longer read the stored permission, so it has to be granted again.':null}
    </p>
    {connection.missing_scopes&&connection.missing_scopes.length>0&&
     <p className="notice">Google did not grant everything this needs. Matching the roster or writing marks back may not work until you connect again and accept all of it.</p>}
    <button onClick={()=>void connect()} disabled={busy}>Connect again</button>
    <button onClick={()=>void disconnect()} disabled={busy}>Disconnect</button>
   </>:<>
    <p>Connect your Google account to post work to courses you teach. You can disconnect at any time, which also withdraws the permission at Google.</p>
    <button onClick={()=>void connect()} disabled={busy}>Connect Google Classroom</button>
   </>}
  </section>

  {connection.connected&&<section>
   <h3>Course</h3>
   {link?.linked?<>
    <p>
     This class posts to <strong>{link.google_course_name}</strong>, linked on {when(link.linked_at)}.
    </p>
    <button onClick={()=>void unlinkCourse()} disabled={busy}>Unlink this course</button>
   </>:<>
    <p>Choose the Google Classroom course this class posts to. A course can be linked to one class at a time.</p>
    {courses===undefined
     ?<button onClick={()=>void pickCourse()} disabled={busy}>Choose a course</button>
     :<ul className="course-list">
       {courses.map(course=><li key={course.google_course_id}>
        <span>{course.name}{course.section?<> · {course.section}</>:null}</span>
        {course.linked_class_id
         // Shown as taken rather than offered and then refused.
         ?<span className="muted">{course.linked_class_id===classId?'Linked to this class':'Linked to another class'}</span>
         :<button onClick={()=>void linkCourse(course.google_course_id)} disabled={busy}>Link</button>}
       </li>)}
       {courses.length===0&&<li className="empty">You do not teach any active courses in Google Classroom.</li>}
      </ul>}
   </>}
  </section>}

  {connection.connected&&link?.linked&&<section>
   <h3>Roster</h3>
   <p>
    {matched===0
     ?'Marks can only be written back once you have said which Google student is which learner in this class.'
     :`${matched} of ${total} ${total===1?'learner':'learners'} matched.`}
   </p>
   {roster===undefined
    ?<button onClick={()=>void loadRoster()} disabled={busy}>{matched===0?'Match the roster':'Review the matches'}</button>
    :<>
      <p className="notice">Check every row before saving. A wrong match puts one learner's mark on another learner's work, so nothing is saved until you do this.</p>
      <ul className="roster-match-list">
       {roster.map(student=><li key={student.google_student_id}>
        <span>{student.full_name}{student.email?<> · <code>{student.email}</code></>:null}</span>
        <label>
         <span className="visually-hidden">Learner for {student.full_name}</span>
         <select
          value={matches[student.google_student_id]??''}
          onChange={e=>setMatches(current=>({...current,[student.google_student_id]:e.target.value}))}
         >
          <option value="">Not in this class</option>
          {learners.map(learner=><option key={learner.learner_ref} value={learner.learner_ref}>
           {learner.display_name} ({learner.learner_ref})
          </option>)}
         </select>
        </label>
        {student.mapped_learner_ref===null&&student.suggested_learner_ref
         // Named as a suggestion, so a teacher knows the platform guessed rather than knew.
         ?<span className="muted">suggested</span>:null}
       </li>)}
       {roster.length===0&&<li className="empty">This Google Classroom course has no students yet.</li>}
      </ul>
      <button onClick={()=>void saveMatches()} disabled={busy}>Save matches</button>
      <button onClick={()=>{setRoster(undefined);setMatches({})}} disabled={busy}>Cancel</button>
     </>}
  </section>}

  {connection.connected&&link?.linked&&<section>
   <h3>Post work to this course</h3>
   <p className="notice">
    The link posted into your course is an ordinary activity address. It has no sign-in built into it,
    so learners open it and sign in as they normally do — which is what keeps their work on their own
    record.
   </p>
   <form onSubmit={e=>{e.preventDefault();void assign(e.currentTarget)}}>
    <label>Activity
     <select name="object_id" required>
      <option value="">Choose an activity</option>
      {assignable.map(object=><option key={object.object_id} value={object.object_id}>{object.title??object.object_id}</option>)}
     </select>
    </label>
    <label>Marked out of
     <input name="max_points" type="number" min={1} max={1000} placeholder="e.g. 10"/>
    </label>
    <p className="muted">Leave the total empty for an activity you are not marking. Marks can only be written back to work that has one.</p>
    <button type="submit" disabled={busy||assignable.length===0}>Post to Google Classroom</button>
   </form>
   {assignable.length===0&&<p className="empty">No published activities are available to post.</p>}
  </section>}
 </div>;
}
