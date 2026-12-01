import React from 'react';
import brandIcon from '../icon.png';
import sessions from '../tour/sessions.png';
import conversation from '../tour/conversation.png';
import queue from '../tour/queue.png';
import {AbsoluteFill, Composition, Img, Sequence, interpolate, registerRoot, useCurrentFrame} from 'remotion';

const ink = '#1b211e';
const orange = '#ab432a';
const scenes = [
  {image:sessions, kicker:'PROJECTS', lines:['一个项目，','多个 Agent。'], detail:'在同一页查看 Codex 与 Claude Code 的进度。'},
  {image:conversation, kicker:'MESSAGE RELAY', lines:['手机发消息，','Mac 来中转。'], detail:'Agent 沿用 Mac 的登录与网络，手机无需模型代理。'},
  {image:queue, kicker:'MESSAGE QUEUE', lines:['下一条指令，','现在改。'], detail:'在执行前编辑或撤回，队列与 Mac 同步。'},
];
function Shot({index}) {
  const f = useCurrentFrame();
  const scene = scenes[index];
  const ease = interpolate(f, [0, 14, 116], [0, .65, 1], {extrapolateRight:'clamp'});
  const zoom = 1 + f * .00036;
  return <AbsoluteFill style={{background:'#f4f2e9',color:ink,fontFamily:'Helvetica Neue, PingFang SC, sans-serif',overflow:'hidden'}}>
    <svg width="1280" height="720" style={{position:'absolute'}} aria-hidden="true">
      <rect x="722" width="558" height="720" fill="#dbe1cb"/>
      <g fill="none" stroke="#8c9b80" strokeWidth="1.4" transform="rotate(-23 1070 375)">
        {[0,1,2,3,4].map(i=><ellipse key={i} cx="1070" cy="375" rx={190+i*70} ry={290+i*68}/>)}
      </g>
    </svg>
    <div style={{position:'absolute',top:49,left:56,display:'flex',alignItems:'center',gap:13,fontSize:32,fontWeight:650,letterSpacing:-1.3}}>
      <Img src={brandIcon} style={{width:46,height:46,borderRadius:12}}/>MobileLink
    </div>
    <div style={{position:'absolute',left:60,top:175,transform:'translateY('+((1-ease)*19)+'px)'}}>
      <div style={{font:'bold 19px Menlo, monospace',color:orange,letterSpacing:2.3}}>{scene.kicker}</div>
      <div style={{fontSize:81,letterSpacing:-5,lineHeight:1.16,fontWeight:750,marginTop:26}}>{scene.lines[0]}<br/>{scene.lines[1]}</div>
      <div style={{fontSize:23,marginTop:30,color:'#495249'}}>{scene.detail}</div>
    </div>
    <div style={{position:'absolute',left:60,right:620,bottom:50,borderTop:'1px solid #a9aea2',paddingTop:15,font:'17px Menlo, monospace'}}>Mac ↔ Mobile <span style={{float:'right',color:orange}}>0{index+1} / 03</span></div>
    <div style={{position:'absolute',right:128,top:31,width:276,border:'8px solid #252925',borderRadius:30,overflow:'hidden',background:ink,boxShadow:'18px 28px 45px #25352040',transform:'translateX('+((1-ease)*27)+'px) rotate('+(-4+ease*2)+'deg) scale('+zoom+')'}}>
      <Img src={scene.image} style={{display:'block',width:'100%'}}/>
    </div>
    <div style={{position:'absolute',right:33,bottom:20,fontSize:16,color:'#394637'}}>iPhone 模拟器 · 原生客户端</div>
  </AbsoluteFill>;
}
function Film() {
  return <AbsoluteFill>{scenes.map((s,i)=><Sequence name={s.kicker} key={s.image} from={120*i} durationInFrames={120}><Shot index={i}/></Sequence>)}</AbsoluteFill>;
}
registerRoot(()=> <Composition id="MobileLinkTour" component={Film} width={1280} height={720} fps={24} durationInFrames={360}/>);
