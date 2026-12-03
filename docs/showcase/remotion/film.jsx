import React from 'react';
import { AbsoluteFill, Composition, Easing, Img, interpolate, registerRoot, Sequence, useCurrentFrame } from 'remotion';
import icon from '../icon.png';
import chats from '../privacy-demo/01-project-agents.png';
import conversation from '../privacy-demo/02-resume-conversation.png';
import editQueue from '../privacy-demo/03-edit-queue.png';
import recent from '../privacy-demo/04-task-status.png';
import usage from '../privacy-demo/06-usage-history.png';
import environments from '../privacy-demo/07-connected-mac.png';
import routes from '../privacy-demo/08-connection-options.png';
import diff from '../privacy-demo/09-code-diff.png';
import result from '../privacy-demo/10-result-review.png';
import settings from '../privacy-demo/11-settings.png';
import savedQueue from '../privacy-demo/12-queue-saved.png';
import editedText from '../privacy-demo/13-edited-text.png';
import reviewThread from '../privacy-demo/14-review-thread.png';
import workspace from '../privacy-demo/15-workspace-files.png';
import reviewDraft from '../privacy-demo/16-review-draft.png';

const stories = {
  chats: ['Chats', 'One project. Three agents.', 'Open the same Codex, Claude Code and DeepSeek Harness chats you use on your Mac.'],
  conversation: ['Chats', 'Pick up the same conversation.', 'Read the reply, open the tool output and see which subagents are still running.'],
  queue: ['Chats', 'Change the next instruction.', 'Open a queued message, add a detail and save it back to the queue.'],
  saved: ['Chats', 'The edit is in the queue.', 'The Mac receives the updated instruction before the agent runs it.'],
  recent: ['Recent', 'See what needs you.', 'Approvals, failed tasks and work ready for review sit at the top.'],
  review: ['Recent', 'Inspect the work.', 'Open a finished chat, then check its changed files and result in Workspace.'],
  handoff: ['Recent', 'Send it for another review.', 'MobileLink brings the original branch and report into the new review draft.'],
  settings: ['Settings', 'Connect to your own Mac.', 'Pair with a code. The phone uses the model login and network already set up on your Mac.'],
  routes: ['Settings', 'Set up a route that works for you.', 'Use private HTTPS on your network, a cloud relay or an SSH tunnel.'],
  usage: ['Settings', 'See how much you use.', 'Check Token totals and recent history for each agent in Usage.'],
};

// Tap positions are normalized within the cropped app screenshots.
const steps = [
  { image: chats, story: 'chats', seconds: 4.0, tap: [.29, .193] },
  { image: conversation, story: 'conversation', seconds: 4.2, tap: [.797, .825] },
  { image: editQueue, story: 'queue', seconds: 2.7, tap: [.34, .877], transition: 'soft' },
  { image: editedText, story: 'queue', seconds: 2.3, tap: [.914, .963], transition: 'soft' },
  { image: savedQueue, story: 'saved', seconds: 3.3, tap: [.073, .043], transition: 'back' },
  { image: chats, story: 'chats', seconds: 1.1, tap: [.5, .957], transition: 'soft' },
  { image: recent, story: 'recent', seconds: 3.9, tap: [.28, .33] },
  { image: reviewThread, story: 'review', seconds: 2.4, tap: [.932, .043] },
  { image: workspace, story: 'review', seconds: 2.0, tap: [.34, .253] },
  { image: diff, story: 'review', seconds: 3.0, tap: [.592, .128], transition: 'soft' },
  { image: result, story: 'handoff', seconds: 3.0, tap: [.33, .325] },
  { image: reviewDraft, story: 'handoff', seconds: 3.8, tap: [.073, .045], transition: 'back' },
  { image: recent, story: 'recent', seconds: 1.4, tap: [.834, .958], transition: 'soft' },
  { image: settings, story: 'settings', seconds: 3.5, tap: [.40, .229] },
  { image: environments, story: 'settings', seconds: 2.9, tap: [.26, .432] },
  { image: routes, story: 'routes', seconds: 4.3, tap: [.073, .043], transition: 'back' },
  { image: environments, story: 'settings', seconds: 1.1, tap: [.073, .043], transition: 'back' },
  { image: settings, story: 'usage', seconds: 2.1, tap: [.231, .411] },
  { image: usage, story: 'usage', seconds: 4.5, surface: 'iOS Simulator' },
];

const fps = 24;
const segmentFrames = (seconds) => Math.round(seconds * fps);
const duration = steps.reduce((sum, step) => sum + segmentFrames(step.seconds), 0);
const ease = Easing.out(Easing.cubic);
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' };

function Tap({ point, frame }) {
  if (!point || frame < 0 || frame >= 21) return null;
  const progress = frame / 20;
  return (
    <div style={{
      position: 'absolute', left: point[0] * 100 + '%', top: point[1] * 100 + '%',
      width: 20, height: 20, background: '#164ce3', border: '2px solid #fff', borderRadius: '50%',
      boxShadow: '0 0 0 8px #164ce345', transform: `translate(-50%, -50%) scale(${.65 + progress * 1.3})`,
      opacity: Math.min(1, 1.3 - progress * 1.3), pointerEvents: 'none',
    }} />
  );
}

function Shot({ step, previous }) {
  const frame = useCurrentFrame();
  const change = interpolate(frame, [0, 9], [0, 1], { ...clamp, easing: ease });
  const [tab, title, detail] = stories[step.story];
  const shift = previous?.transition === 'back' ? -46 : previous?.transition === 'soft' ? 0 : 46;
  const screens = [
    previous && <Img key="old" src={previous.image} style={{
      position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 1 - change,
      transform: `translateX(${-shift * change}px)`,
    }} />,
    <Img key="now" src={step.image} style={{
      position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: previous ? change : 1,
      transform: `translateX(${previous ? shift * (1 - change) : 0}px)`,
    }} />,
  ];
  return (
    <AbsoluteFill style={{ background: '#eef0e9', color: '#182423', fontFamily: 'Helvetica Neue, Arial, sans-serif' }}>
      <div style={{ position: 'absolute', left: 746, top: 0, bottom: 0, width: 534, background: 'linear-gradient(150deg, #dfe9eb, #c6d7cc)' }} />
      <div style={{ position: 'absolute', left: 72, top: 58, display: 'flex', alignItems: 'center', gap: 12, fontSize: 29, fontWeight: 700, letterSpacing: -1 }}>
        <Img src={icon} style={{ width: 41, height: 41, borderRadius: 11 }} />MobileLink
      </div>
      <div style={{ position: 'absolute', left: 72, top: 182, width: 632 }}>
        <div style={{ color: '#1c4d41', fontSize: 19, fontWeight: 650, marginBottom: 24 }}>{tab}</div>
        <div style={{ fontSize: 67, lineHeight: 1.04, letterSpacing: -3.1, fontWeight: 730 }}>{title}</div>
        <div style={{ marginTop: 28, maxWidth: 560, color: '#354c48', fontSize: 27, lineHeight: 1.34 }}>{detail}</div>
      </div>
      <div style={{ position: 'absolute', left: 72, bottom: 51, color: '#40544d', fontSize: 17 }}>
        {step.surface ?? 'Android capture'} · Demo workspace
      </div>
      <div style={{
        position: 'absolute', left: 843, top: 30, width: 322, height: 648.5,
        outline: '5px solid #20332f', borderRadius: 25, overflow: 'hidden',
        background: '#f8f8f8', boxShadow: '0 16px 35px #263e3640',
      }}>
        {screens}
        <Tap point={step.tap} frame={frame - segmentFrames(step.seconds) + 21} />
      </div>
    </AbsoluteFill>
  );
}

function Film() {
  let from = 0;
  return <AbsoluteFill>{steps.map((step, index) => {
    const length = segmentFrames(step.seconds);
    const start = from;
    from += length;
    return <Sequence key={start} name={stories[step.story][1]} from={start} durationInFrames={length}>
      <Shot step={step} previous={steps[index - 1]} />
    </Sequence>;
  })}</AbsoluteFill>;
}

registerRoot(() => <Composition id="MobileLinkTour" component={Film} width={1280} height={720} fps={fps} durationInFrames={duration} />);
