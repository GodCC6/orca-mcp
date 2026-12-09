import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const command = argv.slice(0, 2).join(' ');
const command3 = argv.slice(0, 3).join(' ');
const flag = name => argv.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3);
const envIndex = argv.indexOf('--environment');
const environment = envIndex !== -1 ? argv[envIndex + 1] : 'local';
const home = process.env.HOME;
const fixture = name => join(home, name);
const success = result => console.log(JSON.stringify({ ok: true, result }));
const failure = code => {
  console.log(JSON.stringify({ ok: false, error: { code, message: 'Fixture error' } }));
  process.exitCode = 1;
};
const config = JSON.parse(readFileSync(fixture('scenario.json'), 'utf8'));
const unrelatedReply = config.scenario === 'unrelated' || config.scenario === 'cancel_wait';
const botSessionId = environment === 'remote-host' ? 'remote-bot-session-1' : 'bot-session-1';
const historyFileFor = sessionId => fixture('bot-history-' + environment + '-' + sessionId + '.json');
const readBotHistory = sessionId => existsSync(historyFileFor(sessionId)) ? JSON.parse(readFileSync(historyFileFor(sessionId), 'utf8')) : [];
const writeBotHistory = (sessionId, entries) => writeFileSync(historyFileFor(sessionId), JSON.stringify(entries));

if (argv[0] === '--version') {
  console.log('1.4.296');
} else if (argv[0] === 'agent-context') {
  const commands = [
    { command: 'worktree ps', flags: ['limit'] },
    { command: 'worktree show', flags: ['worktree'] },
    { command: 'worktree create', flags: ['setup', 'repo', 'no-parent'] },
    { command: 'repo list', flags: [] },
    { command: 'repo show', flags: ['repo'] },
    { command: 'agent installed', flags: [] },
    { command: 'agent list', flags: [] },
    { command: 'agent read', flags: ['limit'] },
    { command: 'agent wait', flags: ['timeout'] },
    { command: 'agent launch', flags: ['worktree', 'prompt'] },
    { command: 'agent send', flags: config.scenario === 'missing_feature' ? ['id'] : ['id', 'text'] },
    { command: 'bot list', flags: [] },
    { command: 'bot chats', flags: ['bot', 'all'] },
  ];
  console.log(JSON.stringify({ schemaVersion: 1, commands }));
} else if (config.scenario === 'offline') {
  if (argv[0] === 'status') success({ app: { running: false }, runtime: { state: 'not_running' } });
  else failure('runtime_unavailable');
} else if (config.scenario === 'malformed') {
  console.log('{broken');
} else if (argv[0] === 'status') {
  success({
    app: { running: true },
    runtime: {
      state: 'ready', appVersion: '1.4.296',
      capabilities: ['orchestration.contract.v1', 'ignored.internal.cap'],
    },
    graph: { state: 'ready' },
  });
} else if (command === 'repo list') {
  if (environment === 'remote-host') {
    success({
      repos: [{ id: 'remote-repo', path: '/srv/repos/app', displayName: 'Remote App', kind: 'git', hostId: 'remote-host' }],
    });
  } else {
    success({
      repos: [
        { id: 'fixture', path: config.worktree, displayName: 'Fixture Repo', kind: 'git', hostId: 'local' },
        { id: 'remote-repo', path: '/remote/repo', displayName: 'Remote', kind: 'git', hostId: 'remote-1' },
      ],
    });
  }
} else if (command === 'repo show') {
  const id = flag('repo')?.replace(/^id:/, '');
  if (id === 'remote-repo') {
    success({ repo: { id: 'remote-repo', path: '/remote/repo', displayName: 'Remote', kind: 'git', hostId: environment === 'remote-host' ? 'remote-host' : 'remote-1' } });
  } else {
    success({ repo: { id: id ?? 'fixture', path: config.worktree, displayName: 'Fixture Repo', kind: 'git', hostId: 'local' } });
  }
} else if (command === 'worktree ps') {
  if (environment === 'remote-host') {
    success({
      worktrees: [{
        worktreeId: 'remote-repo::/srv/repos/app', repoId: 'remote-repo', path: '/srv/repos/app',
        displayName: 'remote-main', branch: 'main', hostId: 'remote-host', isBare: false,
        address: { environment: 'remote-host', worktree: 'id:remote-repo::/srv/repos/app' },
      }],
      totalCount: 1, truncated: false,
    });
  } else {
    success({
      worktrees: [{
        worktreeId: 'fixture::' + config.worktree, repoId: 'fixture', path: config.worktree,
        displayName: 'Fixture', branch: 'main', hostId: 'local', isBare: false,
        address: { environment: 'local', worktree: 'id:fixture::' + config.worktree },
      }],
      totalCount: 1, truncated: false,
    });
  }
} else if (command === 'worktree show') {
  if (environment === 'remote-host') {
    success({ worktree: {
      id: 'remote-repo::/srv/repos/app', repoId: 'remote-repo', path: '/srv/repos/app',
      displayName: 'remote-main', branch: 'main', hostId: 'remote-host', isBare: false,
      address: { environment: 'remote-host', worktree: 'id:remote-repo::/srv/repos/app' },
    } });
  } else {
    success({ worktree: {
      id: 'fixture::' + config.worktree, repoId: 'fixture', path: config.worktree,
      displayName: 'Fixture', branch: 'main', hostId: 'local', isBare: false,
      address: { environment: 'local', worktree: 'id:fixture::' + config.worktree },
    } });
  }
} else if (command === 'worktree create') {
  const name = flag('name');
  success({
    worktree: {
      id: (environment === 'remote-host' ? 'remote-repo::' : 'fixture::') + name,
      repoId: flag('repo')?.replace(/^id:/, '') ?? 'fixture',
      path: join(environment === 'remote-host' ? '/srv/repos' : config.worktree, name),
      displayName: name, branch: flag('base-branch') ?? 'main',
      hostId: environment, isBare: false,
      address: { environment, worktree: 'id:' + (environment === 'remote-host' ? 'remote-repo::' : 'fixture::') + name },
    },
  });
} else if (command === 'agent installed') {
  success({
    agents: [
      { id: 'claude', name: 'Claude Code', default: true },
      { id: 'codex', name: 'Codex' },
    ],
  });
} else if (command === 'agent list') {
  const worktreeFilter = flag('worktree');
  const sessions = environment === 'remote-host'
    ? [
        { orcaSessionId: botSessionId, kind: 'chat', agent: 'pi', state: 'done', title: 'RemoteBotA', worktreeId: 'folder:remote-bota' },
      ]
    : [
        { orcaSessionId: 'orca_session_id:s1', kind: 'chat', agent: 'claude', state: 'idle', title: 'Session 1', worktreeId: 'fixture::' + config.worktree },
        { orcaSessionId: botSessionId, kind: 'chat', agent: 'pi', state: 'done', title: 'Fixture', worktreeId: 'folder:fixture-bot' },
      ];
  success({
    agents: worktreeFilter ? sessions.filter(item => 'id:' + item.worktreeId === worktreeFilter) : sessions,
  });
} else if (command === 'agent wait') {
  const reqId = argv[2];
  if (config.scenario === 'cancel_wait') {
    const wait = new Promise(resolve => setTimeout(resolve, Number(flag('timeout')) * 1_000));
    writeFileSync(fixture('waiting-' + reqId), '');
    await wait;
  }
  if (unrelatedReply) {
    success({ requestId: reqId, status: 'timeout' });
    process.exitCode = 2;
  } else if (reqId.startsWith('agent_req_')) {
    success({ requestId: reqId, status: config.scenario === 'pending' ? 'waiting' : 'done', outcome: 'success' });
  } else {
    success({ requestId: reqId, state: 'timeout' });
    process.exitCode = 2;
  }
} else if (command === 'agent launch') {
  success({ action: 'launch', environment, agent: flag('agent'), worktree: flag('worktree'), prompt: flag('prompt') });
} else if (command === 'agent send') {
  const id = flag('id');
  const text = flag('text') ?? '';
  if (id === 'orca_session_id:s1') {
    success({ action: 'send', environment, id, text });
  } else {
    if (config.scenario === 'send_rejected') {
      failure('session_not_found');
    } else {
      const targetSessionId = id.replace(/^orca_session_id:/, '') || botSessionId;
      const match = text.match(/\[MCP ([0-9a-f-]+)\]/i);
      const reqId = match ? match[1] : 'unknown';
      appendFileSync(fixture('sent.log'), reqId + '\n');
      const entries = readBotHistory(targetSessionId);
      if (unrelatedReply) {
        entries.push({ kind: 'message', role: 'user', text: 'Subject: unrelated' });
        entries.push({ kind: 'message', role: 'assistant', text: 'Other conversation' });
      } else {
        entries.push({ kind: 'message', role: 'user', text });
        if (config.scenario === 'pending') {
          entries.push({ kind: 'question', text: 'Choose a color.', pending: true });
        } else {
          const replyText = targetSessionId === 'remotebotb-home-1'
            ? 'RemoteBotB home reply'
            : environment === 'remote-host'
              ? 'Remote BotA reply'
              : 'Fixture reply';
          entries.push({ kind: 'message', role: 'assistant', text: replyText });
        }
      }
      writeBotHistory(targetSessionId, entries);
      if (config.scenario !== 'lost_response') {
        success({
          status: 'accepted',
          receipt: { v: 1, kind: 'chat', orcaSessionId: targetSessionId, requestId: 'agent_req_' + reqId },
          mutation: { requestId: 'agent_req_' + reqId, replayed: false },
        });
      }
    }
  }
} else if (command === 'bot list') {
  success({
    bots: [
      { id: 'fixture-bot', name: 'Fixture', agent: 'pi', paused: false },
      { id: 'remote-bota', name: 'RemoteBotA', agent: 'pi', paused: false, server: { name: 'remote-host' } },
      { id: 'remote-botb', name: 'RemoteBotB', agent: 'antigravity', paused: false, server: { name: 'remote-host' } },
    ],
  });
} else if (command === 'bot chats') {
  const botName = flag('bot');
  if (environment === 'remote-host' && botName === 'RemoteBotB') {
    success({
      chats: [
        { id: 'remotebotb-old-task-0', title: 'Old Task', home: false, closed: false },
        { id: 'chat:orca_session_id:remotebotb-closed-0', title: 'Old Home', home: true, closed: true },
        { id: 'remotebotb-home-1', title: 'Home', home: true, closed: false, lastSaid: 'PR #12 ready' },
      ],
    });
  } else {
    success({ chats: [] });
  }
} else if (command3 === 'bot work list') {
  success({
    work: [{ bot: flag('bot'), environment, state: 'done', pr: '#12' }],
  });
} else if (command3 === 'bot item list') {
  success({
    items: [{ number: 42, title: 'Ship RemoteBotB PR #12', status: 'in_progress', bot: flag('bot'), environment }],
  });
} else if (command === 'agent read') {
  const id = argv[2].split(':')[1];
  if (id === 's1') {
    success({ orcaSessionId: 's1', kind: 'chat', state: 'done', entries: [{ kind: 'message', role: 'assistant', text: 'Agent hi' }] });
  } else {
    const entries = readBotHistory(id);
    success({ orcaSessionId: id, kind: 'chat', entries, ...(config.scenario === 'pending' ? {} : { state: 'done' }) });
  }
} else {
  failure('unknown_command');
}
