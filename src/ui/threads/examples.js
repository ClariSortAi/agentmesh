// These scenarios are simulations. They never enter the journal or start a worker.
const demos = [
  {id:'release',title:'Build 48 release',tag:'Simulation',label:'Three agents'},
  {id:'double',title:'Two questions, one reply',tag:'Simulation',label:'Routing test'}
];
const scenarios=[
 {id:'full',label:'Round trip',hint:'The original session receives a decision.'},
 {id:'offline',label:'Reviewer offline',hint:'The request expires without a test result.'},
 {id:'newer',label:'Build replaced',hint:'A late answer belongs to the earlier build.'}
];
const msg=(id,from,to,kind,parent,time,body,headline,meaning,extra={})=>({id,from,to,kind,parent,time,body,headline,meaning,...extra});
let actors=['grok','claude-code','codex'],scenario='full',strict=true;
function release(){
 const [a,b,c]=actors;
 const q=msg('a',a,b,'request',null,'0:00','Can you check the Windows installer before I announce the release?','Release check requested',nameOf(a)+' is waiting for a decision about build 48.');
 const second=msg('b',b,c,'request','a','0:04','Can you test build 48 on a clean Windows machine?','Installer check requested',nameOf(b)+' asked '+nameOf(c)+' to verify one detail. The original question stays open.');
 const evidence=msg('c',c,b,'reply','b','0:26','First launch failed. The WebView2 runtime is missing.','Clean install failed',nameOf(c)+' returned the test result to '+nameOf(b)+'. The caller is still waiting.',{test:true,tone:'fail'});
 const hold=msg('d',b,a,'reply','a','0:31','Hold build 48. We need to bundle WebView2 and retest.','Hold recommended','The recommendation is on the way back to '+nameOf(a)+'. Delivery is still unconfirmed.',{tone:'hold'});
 const ack=msg('e',a,null,'received','d','0:34','I’ll hold the announcement until the new build passes.','Release on hold',nameOf(a)+' received the decision in the original conversation. The next build needs a clean install test.',{tone:'hold',ack:true});
 const waiting=msg('f',b,c,'queue','b','0:05','The review session went offline. The request is queued for up to ten minutes.','Waiting for '+nameOf(c),'Only the selected session can answer. No replacement session was started.',{system:true,tone:'hold'});
 const blocked=msg('g',b,a,'reply','a','10:04','The review timed out. I can’t verify this installer yet. Hold the announcement.','Review timed out','No test result came back. '+nameOf(b)+' warned '+nameOf(a)+' that the installer is still unverified.',{tone:'fail'});
 const change=msg('h',a,b,'request','a','0:12','Build 49 just replaced 48. Please base the release decision on 49.','Build 49 is current','The check in progress covers the previous build.',{tone:'hold'});
 const late=msg('i',c,b,'reply','b','0:26','Build 48 failed on a clean machine. It needs the WebView2 runtime.','Old result retained','This test stays attached to build 48. It cannot settle the question about 49.',{test:true,tone:'hold',late:true});
 const fresh=msg('j',b,a,'reply','h','0:32','The result I received covers 48. Build 49 still needs a clean install test.','Build 49 needs a test','The earlier result remains visible. The current release decision stays open.',{tone:'hold'});
 const es=scenario==='full'?[q,second,evidence,hold,ack]:scenario==='offline'?[q,second,waiting,blocked]:[q,second,change,late,fresh];
 return {topic:'Can we ship build 48?',group:'Release',summary:'This is a simulated conversation. Changing the route never starts an agent.',actors:actors.slice(),events:es,
 checkpoint:'Original request',scope:'Build 48 · Windows',extra:scenario==='full'?'1 test, 1 decision':scenario==='offline'?'10 minute deadline':'Build 49 supersedes 48'};
}
function lab(){
 const es=[
 msg('a','A','B','request',null,'1','What color is the label?','First question open','Each question gets a separate request ID.'),
 msg('b','A','B','request',null,'2','How many copies?','Two open questions','Both questions share a thread and a recipient. Each needs its own answer.'),
 msg('c','B','A','reply','b','3','A dozen copies.',strict?'Only quantity answered':'Both tasks closed',strict?'Matching the parent ID keeps the color question open. It has no linked reply.':'Matching on the thread also used “A dozen copies” as the answer to the color question.',{tone:strict?'ok':'fail'})];
 return {topic:'Two questions, one reply',group:'Routing test',actors:['A','B'],events:es,summary:'Simulation based on two concurrent requests. The current worker matches the exact request.',lab:true};
}
