// 영역별 카탈로그를 하나로 묶는다.
import common from './common.js';
import home from './home.js';
import status from './status.js';
import work from './work.js';
import shell from './shell.js';
import attach from './attach.js';
import labels from './labels.js';
import intake from './intake.js';
import spec from './spec.js';
import qa from './qa.js';
import project from './project.js';
import decisions from './decisions.js';
import chat from './chat.js';
import goals from './goals.js';
import quiet from './quiet.js';
import devices from './devices.js';
import agents from './agents.js';
import page from './page.js';
import settings from './settings.js';
import srvcards from './srvcards.js';
import srverrors from './srverrors.js';
import srvother from './srvother.js';
import srvquiet from './srvquiet.js';
import srvgoals from './srvgoals.js';
import srvagents from './srvagents.js';
import srvdevices from './srvdevices.js';

export default Object.freeze({ ...common, ...home, ...status, ...work, ...shell, ...attach, ...labels, ...intake, ...spec, ...qa, ...project, ...decisions, ...chat, ...goals, ...quiet, ...devices, ...agents, ...page, ...settings, ...srvcards, ...srverrors, ...srvother, ...srvquiet, ...srvgoals, ...srvagents, ...srvdevices });
