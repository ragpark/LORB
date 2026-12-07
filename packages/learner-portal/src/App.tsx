import * as Dialog from '@radix-ui/react-dialog';import {format} from 'date-fns';import {useEffect,useRef,useState,useSyncExternalStore} from 'react';import {apiRequest,ApiProblem} from './api.js';import type {Config} from './config.js';import {diagnostics} from './diagnostics.js';import {verifyLaunchDescriptor} from './descriptor.js';import {fetchCourses,type CatalogueObject,type Course} from './catalogue.js';import {getErrorCopy} from './errors.js';import {acceptPlayerMessage} from './messages.js';import {installTabCloseClear,tokenStore,adminTokenStore} from './security.js';import {AdminWorkspace} from './admin.js';import {adminSignIn,adminSignInAgain,adminSignInIntent,completeAdminSignIn} from './admin-auth.js';
import {allowsDevelopmentSignIn,environmentNotice,createAuthClient,type AuthClient,session as providerSession} from '@lorb/web-auth';
import {Marketplace,MarketplacePlacements} from './marketplace.js';
/**
 * The notice a non-production portal carries, so a learner or a teacher can tell that the work they
 * are doing here is not the work of record. Production shows nothing.
 */
export const environmentNoticeFor=environmentNotice;
type ObjectRecord=CatalogueObject;type Package={semver:string;sha256:string;delivery_profile:string};
// One launch option an external embed declares: the publisher fixes the name and the permitted
// values, whoever launches picks one of them. Mirrors launchParameterDeclarationSchema.
type LaunchOption={name:string;label:string;values:string[];default?:string};type Page='signin'|'courses'|'catalogue'|'detail'|'launch'|'summary'|'error'|'admin'|'marketplace';
const developmentIdentities=['learner-a','learner-b'];
/**
 * A provider callback is completed once per document load.
 *
 * StrictMode mounts the application twice in a development build, and OidcClient deletes the PKCE
 * verifier the moment it is used — deliberately, so a replayed callback cannot complete a sign-in.
 * A second attempt at the same callback therefore finds the handshake gone and reports a response
 * that does not match this browser's request, which is the right answer for a replay and the wrong
 * one for this tab's own callback being handled twice. Module scope rather than a ref: it has to
 * survive the remount that causes the problem.
 */
let callbackCompleted=false;
/**
 * The activity a learner arrived for, from a `#/object/<id>` link.
 *
 * Coursework posted into a Google Classroom course carries this link, and it has to survive the
 * identity provider's redirect — which replaces the document and discards the hash — so the target
 * is parked in sessionStorage for the length of the sign-in and taken once. sessionStorage rather
 * than localStorage: it is scoped to this tab and cleared with it, so a shared machine does not
 * reopen the previous learner's activity. Single use, because after the first resolution the
 * learner is navigating for themselves and being dragged back would be a trap.
 */
const courseworkTarget={
 key:'lorb.learner.courseworkTarget',
 /** Reads the hash, parks the id, and reports whether there is one to resolve. */
 capture():string|undefined{
  const match=/^#\/object\/([A-Za-z\d-]{1,64})$/.exec(location.hash);
  if(!match?.[1])return undefined;
  // The hash is cleared immediately so a reload does not keep forcing the learner back here.
  history.replaceState(null,'',location.pathname+location.search);
  try{sessionStorage.setItem(courseworkTarget.key,match[1])}catch{/* private mode: the id stays in memory for this load only */}
  return match[1];
 },
 take():string|undefined{
  try{const value=sessionStorage.getItem(courseworkTarget.key);if(value)sessionStorage.removeItem(courseworkTarget.key);return value??undefined}catch{return undefined}
 },
 clear(){try{sessionStorage.removeItem(courseworkTarget.key)}catch{/* nothing to clear */}},
};
export function App({config}: {config:Config}){const [page,setPage]=useState<Page>(tokenStore.get()?'courses':'signin');const [courses,setCourses]=useState<Course[]>([]);const [course,setCourse]=useState<Course>();const [selected,setSelected]=useState<ObjectRecord>();const [pkg,setPkg]=useState<Package>();const [launch,setLaunch]=useState<{player_url:string;signed_descriptor:string;correlation_id:string}>();const [notice,setNotice]=useState('');const [summary,setSummary]=useState<{complete:boolean;at:string;correlation:string;unsaved?:boolean}>();const [problem,setProblem]=useState<{code:string;correlation:string;recoverable:boolean}>();const [sessionEnd,setSessionEnd]=useState('');const [leak,setLeak]=useState(false);const [options,setOptions]=useState<LaunchOption[]>([]);const [chosen,setChosen]=useState<Record<string,string>>({});const frame=useRef<HTMLIFrameElement>(null);
 useEffect(()=>installTabCloseClear(),[]);useEffect(()=>{if(location.hash.startsWith('#/launch')&&!launch){setPage(tokenStore.get()?'courses':'signin');setNotice('Launch links cannot be reopened. Choose the activity from your course.')}},[]);
 // An activity link, as posted into a Google Classroom course. Unlike a launch link this one *is*
 // reopenable: it names an object, carries no credential and no attempt, and resolves against
 // whoever is signed in — which is what keeps a learner's evidence on their own pseudonym.
 useEffect(()=>{if(courseworkTarget.capture()&&!tokenStore.get())setNotice('Sign in to open this activity.')},[]);
 const [resolving,setResolving]=useState(false);
 const load=async()=>{try{
  const fetched=await fetchCourses(config,()=>setLeak(true));
  setCourses(fetched);
  // The open course follows the refreshed data, so returning from a launch shows current state.
  setCourse(current=>current?fetched.find(candidate=>candidate.repository_id===current.repository_id)??current:current);
 }catch(e){showProblem(e)}};
 useEffect(()=>{if(page==='courses'||page==='catalogue'||page==='marketplace')void load()},[page]);
 /**
  * Opens the activity a coursework link named, once the catalogue is in hand.
  *
  * Runs on the courses page only, which is where every sign-in lands, so one path serves both the
  * already-signed-in learner and the one who had to sign in on the way. An object the learner has
  * no course for is not an error to show them: it has been unassigned or withdrawn, and the courses
  * they do have are the useful answer.
  */
 useEffect(()=>{
  if(page!=='courses'||courses.length===0||resolving)return;
  const objectId=courseworkTarget.take();
  if(!objectId)return;
  const found=courses.flatMap(candidate=>candidate.objects.map(object=>({course:candidate,object})))
   .find(entry=>entry.object.object_id===objectId);
  if(!found){setNotice('That activity is not in your courses. It may have been withdrawn.');return}
  setResolving(true);
  setCourse(found.course);
  void detail(found.object).finally(()=>setResolving(false));
 },[page,courses]);
 function showProblem(error:unknown,recoverable=false){const e=error instanceof ApiProblem?error:new ApiProblem('UNKNOWN_ERROR',crypto.randomUUID());setProblem({code:e.code,correlation:e.correlationId,recoverable});setPage('error')}
 // Sign-in. A configured identity provider is the only way in wherever one exists; the development
 // path below is unreachable in any other environment, and configuration refuses to build a portal
 // without a provider outside development.
 const oidc=useRef<AuthClient|undefined>(config.auth?createAuthClient(config.auth):undefined);
 // One redirect URI serves both sign-ins, so the returning browser is asked which one it started
 // before its token is adopted: a teacher's token in the learner's slot would open the catalogue as
 // somebody who is not signed in to it, and the administration area would still have nothing.
 useEffect(()=>{const client=oidc.current;if(!client||callbackCompleted)return;callbackCompleted=true;void client.completeSignIn().then(completed=>{
  // No callback in this document, so any administration intent recorded here belongs to a sign-in
  // that was never finished — the teacher pressed Back at the provider — and must not be left to be
  // claimed by whatever sign-in this tab completes next.
  if(!completed){adminSignInIntent.clear();return}
  const token=providerSession.token;if(!token)return;
  if(completeAdminSignIn(token)){setPage('admin');return}
  tokenStore.set(token);setPage('courses');
 }).catch(e=>{adminSignInIntent.clear();showProblem(e,true)})},[]);
 const signIn=async(index:number)=>{
  // This tab is signing a learner in; an administration intent still recorded here is abandoned.
  adminSignInIntent.clear();
  const client=oidc.current;
  if(client){await client.signIn().catch(e=>showProblem(e,true));return}
  if(!allowsDevelopmentSignIn(config.environment)){showProblem(new Error('No identity provider is configured for this environment.'),false);return}
  try{const response=await fetch(config.developmentLoginUrl,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({subject:developmentIdentities[index]})});if(!response.ok)throw new Error('Sign-in failed');const body=await response.json() as {access_token:string};tokenStore.set(body.access_token);setPage('courses')}catch(e){showProblem(e,true)}
 };
 const signOut=()=>{courseworkTarget.clear();tokenStore.clear();setCourses([]);setCourse(undefined);setPage('signin');oidc.current?.signOut()};
 const adminOut=()=>{adminTokenStore.clear();adminSignInIntent.clear();setPage('signin')};
 // With a provider this navigates away and the workspace opens when the browser returns; without
 // one the session is already filled by the time the call resolves.
 const enterAdmin=async()=>{try{await adminSignIn(config);if(adminTokenStore.get())setPage('admin')}catch(e){showProblem(e,true)}};
 // An external embed may declare launch options its publisher will let the person launching it
 // choose. They are read from the object's own content, so the choices offered are exactly the
 // ones the Runtime API will accept — a value this screen could offer but the API would refuse
 // would be a worse experience than not offering it.
 const detail=async(object:ObjectRecord)=>{setSelected(object);setOptions([]);setChosen({});try{const data=await apiRequest<Package>(config,`package-versions/${object.active_package_version_id}`,{},()=>setLeak(true));setPkg(data);
  // `name` is approved for this one call. The response guard withholds every name-shaped key by
  // default because a name is usually a person's; a launch option's name is an identifier for a
  // query parameter, and without approving it here every option arrives without one — the chooser
  // then sends "undefined" and the Runtime correctly refuses the launch.
  if(object.kind==='external-embed'){try{const content=await apiRequest<{parameters?:LaunchOption[]}>(config,`learning-objects/${object.object_id}/content`,{},()=>setLeak(true),new Set(['name']));const declared=content.parameters??[];setOptions(declared);setChosen(Object.fromEntries(declared.map(o=>[o.name,o.default??o.values[0]!])))}catch{setOptions([])}}
  setPage('detail')}catch(e){showProblem(e)}};
 const launchObject=async()=>{if(!selected)return;try{const data=await apiRequest<{player_url:string;signed_descriptor:string;correlation_id:string}>(config,'launches',{method:'POST',body:JSON.stringify({contract_version:'1.0',consumer_id:'learner-portal',repository_id:selected.repository_id,object_id:selected.object_id,requested_launch_mode:'embedded-iframe',locale:'en-GB',...(options.length?{launch_parameters:chosen}:{})})});await verifyLaunchDescriptor(data.signed_descriptor,config);if(new URL(data.player_url).origin!==config.playerShellOrigin)throw new Error('Player URL origin mismatch');setLaunch(data);setPage('launch');location.hash='/launch'}catch(e){showProblem(e,true)}};
 useEffect(()=>{if(page!=='launch')return;const handler=(event:MessageEvent)=>{const message=acceptPlayerMessage(event,config.allowedShellOrigins,frame.current?.contentWindow??null);if(!message)return;const p=message.payload as any;if(message.type==='module.resize'&&Number(p.width)<=1200&&Number(p.height)<=900&&Number(p.width)>0&&Number(p.height)>0&&frame.current){frame.current.width=String(p.width);frame.current.height=String(p.height)}else if(message.type==='session.expiring'){const expires=typeof p.expires_at==='string'&&!Number.isNaN(Date.parse(p.expires_at))?p.expires_at:'';if(expires)setSessionEnd(expires)}else if(message.type==='experience.complete'){setSummary({complete:true,at:new Date().toISOString(),correlation:message.correlation_id});setPage('summary');location.hash=''}else if(message.type==='experience.exit'){if(p.safe_to_close===false&&p.unsaved_state===true&&!confirm('Your progress may not have been saved. Close this activity?'))return;setSummary({complete:false,at:new Date().toISOString(),correlation:message.correlation_id,unsaved:Boolean(p.unsaved_state)});setPage('summary');location.hash=''}else if(message.type==='experience.error'){setProblem({code:String(p.code),correlation:message.correlation_id,recoverable:Boolean(p.recoverable)});setPage('error')}};window.addEventListener('message',handler);return()=>window.removeEventListener('message',handler)},[page,config]);
 const back=()=>{setLaunch(undefined);setProblem(undefined);setSummary(undefined);setNotice('');setPage(course?'catalogue':'courses');location.hash=''};
 const notice_=environmentNoticeFor(config.environment);const banner=notice_?<div className="environment-notice" role="note">{notice_}</div>:null;if(page==='launch')return <><a className="skip" href="#main">Skip to content</a>{banner}<main id="main" className="launch"><div className="launch-strip"><strong>{selected?.title??'Learning activity'}</strong><button onClick={()=>setPage('catalogue')}>Close activity</button></div>{sessionEnd&&<div className="session">Your session will end at {format(new Date(sessionEnd),'HH:mm')}. Save your work if needed.</div>}<div className="sr-only" aria-live="polite">{sessionEnd&&`Your session will end at ${format(new Date(sessionEnd),'HH:mm')}. Save your work if needed.`}</div>{launch&&<iframe ref={frame} title={selected?.title??'Learning activity'} src={launch.player_url} sandbox={(selected?.kind==='lti-tool'||selected?.kind==='external-embed')?'allow-scripts allow-forms allow-same-origin':'allow-scripts'} width="1200" height="900"/>}</main></>;
 return <><a className="skip" href="#main">Skip to content</a><Header environment={config.environment} signedIn={page!=='signin'} signOut={signOut}/>{banner}{leak&&<div role="alert">SUSPECTED_LEAK — response data was withheld.</div>}<div className="small-screen">The learner portal is designed for tablet or desktop. Please widen your window or use a larger screen.</div><main id="main">{notice&&<p className="notice">{notice}</p>}{page==='signin'&&<section><h1>Sign in</h1>{config.auth
  ?<><p>You will be taken to your organisation&rsquo;s sign-in page.</p><button onClick={()=>void signIn(0)}>Continue to sign in</button></>
  :<><p>No identity provider is configured for this development environment, so a local learner is used.</p>{developmentIdentities.map((x,i)=><button key={x} onClick={()=>void signIn(i)}>Continue as {x}</button>)}</>}
  <hr/><p>Teachers manage classes, learners and assignments in the administration area.</p><button onClick={()=>void enterAdmin()}>Continue as a teacher</button></section>}{page==='admin'&&<AdminWorkspace config={config} onSignOut={adminOut} onSignInAgain={()=>adminSignInAgain(config)}/>}{page==='courses'&&<section><h1>Your courses</h1><p className="lede">Choose a course to see its learning activities.</p><p><button onClick={()=>setPage('marketplace')}>Browse the tool marketplace</button></p><div className="grid">{courses.map(c=><button className="card course-card" key={c.repository_id||'more'} onClick={()=>{setCourse(c);setPage('catalogue')}}><strong>{c.name}</strong><span className="count">{c.objects.length===1?'1 activity':`${c.objects.length} activities`}</span></button>)}{courses.length===0&&<p className="empty">No courses are available yet.</p>}</div></section>}{page==='catalogue'&&course&&<section><nav className="crumbs"><button className="crumb" onClick={()=>{setCourse(undefined);setPage('courses')}}>← Your courses</button></nav><h1>{course.name}</h1><div className="grid">{course.objects.map(o=><button className="card" key={o.object_id} onClick={()=>void detail(o)}><strong>{o.title??'Untitled learning activity'}</strong><span>{o.kind??'native-web-package'}</span><span>Duration: {o.duration??'not stated'}</span></button>)}{course.objects.length===0&&<p className="empty">This course has no activities yet.</p>}</div><MarketplacePlacements course={course} onOpenObject={o=>void detail(o)}/></section>}{page==='marketplace'&&<Marketplace courses={courses} onBack={()=>setPage('courses')} onPlaced={()=>void load()}/>}{page==='detail'&&selected&&<section><button className="crumb" onClick={back}>← {course?.name??'Your courses'}</button><h1>{selected.title??'Untitled learning activity'}</h1><p>{selected.description??'No description is available.'}</p><dl><dt>Delivery profile</dt><dd>{pkg?.delivery_profile}</dd><dt>Active version</dt><dd>{pkg?.semver}</dd><dt>Package SHA-256</dt><dd>{pkg?.sha256.slice(0,12)}</dd></dl>{options.length>0&&<fieldset className="launch-options"><legend>Options for this activity</legend>{options.map(o=><label className="stacked" key={o.name}>{o.label}<select value={chosen[o.name]??o.default??o.values[0]} onChange={e=>setChosen({...chosen,[o.name]:e.target.value})}>{o.values.map(v=><option key={v} value={v}>{v}</option>)}</select></label>)}<p className="lede">These are chosen each time you open the activity. They are not saved to the catalogue.</p></fieldset>}<button onClick={()=>void launchObject()}>Launch activity</button></section>}{page==='summary'&&summary&&<section><h1>{summary.complete?'Activity complete':'Activity closed'}</h1>{summary.complete&&<p>Completed at {format(new Date(summary.at),'d MMMM yyyy, HH:mm')}</p>}{summary.unsaved&&<p>Your progress may not have been saved. Try again from the catalogue.</p>}<p>Correlation ID: {summary.correlation}</p><button onClick={back}>Return to your course</button></section>}{page==='error'&&problem&&<ErrorCard problem={problem} retry={()=>void launchObject()} back={back} signIn={()=>{tokenStore.clear();setPage('signin')}}/>}</main><Diagnostics/></>}
function Header({environment,signedIn,signOut}:{environment:string;signedIn:boolean;signOut:()=>void}){return <header><span className="wordmark">LORB Learner Portal</span>{environment!=='PRODUCTION'&&<span className="environment">{environment}</span>}{signedIn&&<button onClick={signOut}>Sign out</button>}</header>}
function ErrorCard({problem,retry,back,signIn}:{problem:{code:string;correlation:string;recoverable:boolean};retry:()=>void;back:()=>void;signIn:()=>void}){const copy=getErrorCopy(problem.code,problem.correlation);return <section className="error"><h1>{copy.title}</h1><p>{copy.detail}</p>{problem.recoverable&&<button onClick={retry}>Retry</button>}{copy.actions.includes('Sign in' as never)?<button onClick={signIn}>Sign in</button>:<button onClick={back}>Return to your course</button>}<details><summary>Diagnostics</summary><p>Correlation ID: {problem.correlation}</p></details></section>}
function Diagnostics(){const events=useSyncExternalStore(diagnostics.subscribe,diagnostics.snapshot,diagnostics.snapshot);const [open,setOpen]=useState(false);useEffect(()=>{const key=(e:KeyboardEvent)=>{if(e.ctrlKey&&e.altKey&&e.key.toLowerCase()==='d')setOpen(true)};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)},[]);return <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Trigger className="diagnostics">Diagnostics</Dialog.Trigger><Dialog.Portal><Dialog.Overlay className="overlay"/><Dialog.Content className="drawer"><Dialog.Title>Diagnostics</Dialog.Title><Dialog.Description>In-memory integration events. Sensitive values are redacted.</Dialog.Description><ul>{events.map((e,i)=><li key={`${e.at}-${i}`}>{e.at} — {e.kind} — {e.correlationId} {e.errorCode}</li>)}</ul><Dialog.Close>Close</Dialog.Close></Dialog.Content></Dialog.Portal></Dialog.Root>}
