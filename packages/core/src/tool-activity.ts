// Cloud preview rules ported from nia-teams/packages/shared/src/tool-activity.ts.
// Harness aliases and argument adaptation belong at the entry points below.

export const THINKING_ACTIVITY = 'Thinking…';

const basename = (path: string, fallback = '') => path.split('/').pop() || fallback;
const truncate = (text: string, max: number, ellipsis = '…') => text.length > max ? text.slice(0, max) + ellipsis : text;
function tryDecodeURIComponent(text: string): string {
  try { return decodeURIComponent(text); } catch { return text; }
}

// The Cloud formatter only passes a non-empty first line as `task`.
function formatSubagentTitle({ task }: { task: string }): string {
  const title = task.endsWith('.md') && task.includes('/')
    ? basename(task).replace(/\.md$/, '') || basename(task)
    : task.match(/^#\s+(.+)$/)?.[1]?.trim() || task;
  return truncate(title.replace(/\s+/g, ' ').trim(), 80);
}

interface ToolActivity {
  action: string;
  detail?: string;
}

/** Historical recorded names only. Current tools are looked up by exact name. */
const LEGACY_TOOL_ALIASES: Readonly<Record<string, string>> = {
  bash: 'shell', exec: 'shell', execute: 'shell', exec_command: 'shell', box_shell: 'shell',
  mac_box_shell: 'mac_shell',
  file_read: 'read', read_file: 'read', file_write: 'write', write_file: 'write',
  file_edit: 'edit', edit_file: 'edit', strreplace: 'edit',
  mac_file_read: 'mac_read', mac_file_write: 'mac_write', mac_file_edit: 'mac_edit',
  file_list: 'ls', mac_file_list: 'mac_ls', file_search: 'grep', mac_file_search: 'mac_grep',
  glob: 'grep', semanticsearch: 'grep', semantic_search: 'grep', str_replace: 'edit', mac_file_transfer: 'mac_transfer', git: 'gitlab',
};

const HARNESS_TOOL_ALIASES: Readonly<Record<string, string>> = {
  run_command: 'shell', running_command: 'shell', command_execution: 'shell', execute_command: 'shell',
  view_file: 'read', multi_edit: 'edit', replace_file_content: 'edit', multi_replace_file_content: 'edit',
  write_to_file: 'write', create_file: 'write',
  grep_search: 'grep', find: 'grep', find_by_name: 'grep', search_files: 'grep', search: 'grep',
  list_dir: 'ls', list_files: 'ls', search_web: 'web_search', fetch: 'web_fetch', read_url_content: 'web_fetch',
  agent: 'subagent', task: 'subagent',
};

const NIA_TOOL_PREFIX = /^(?:mcp__nia(?:[-_]teams|_deferred)?__|nia(?:[-_]teams|_deferred)?___|nia(?:[-_]teams|_deferred)?[.:/])/i;

function toolNameKey(name: string): string {
  return name.trim().replace(/[.!…。]+$/, '')
    .replace(NIA_TOOL_PREFIX, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase();
}

export function canonicalToolName(name: string): string {
  const key = toolNameKey(name);
  if (Object.hasOwn(HARNESS_TOOL_ALIASES, key)) return HARNESS_TOOL_ALIASES[key]!;
  return Object.hasOwn(LEGACY_TOOL_ALIASES, key) ? LEGACY_TOOL_ALIASES[key]! : key;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function normalizeInput(name: string, input: unknown): ToolInput {
  const fields = record(input) ?? {};
  const aliases: Record<string, string[]> = {};
  if (/^(?:(?:mac|win)_)?shell$/.test(name)) aliases.command = ['command', 'cmd', 'CommandLine', 'command_line', 'commandLine'];
  if (name === 'shell') aliases.description = ['description'];
  if (/^(?:(?:mac|win)_)?(?:read|write|edit|ls)$/.test(name)) {
    aliases.path = ['path', 'file_path', 'target_file', 'AbsolutePath', 'TargetFile', 'DirectoryPath', 'filePath', 'targetFile', 'directoryPath'];
  }
  if (/^(?:(?:mac|win)_)?grep$/.test(name)) aliases.pattern = ['pattern', 'Pattern'];
  if (/^(?:(?:mac|win)_)?grep$|^(?:web|sessions|chat)_search$/.test(name)) aliases.query = ['query', 'Query', 'search_query'];
  if (name === 'web_fetch') aliases.url = ['url', 'Url', 'href'];
  return { ...fields, ...Object.fromEntries(Object.entries(aliases).flatMap(([key, keys]) => {
    const normalized = value(fields, ...keys);
    return normalized ? [[key, normalized]] : [];
  })) };
}

function value(input: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const candidate = input[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
}

function skillNameFromPath(path: string): string | undefined {
  const normalized = normalizePath(path).replace(/^\.\//, '');
  const match = normalized.match(/^(?:\/workspace\/skills|skills|\/managed-skills)\/([^/]+)\/SKILL\.md$/);
  const skillName = match?.[1];
  return skillName && skillName !== '.' && skillName !== '..' ? skillName : undefined;
}

function formatActivityDetailText(raw: string, maxLength = 72): string | undefined {
  const normalized = raw
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized ? truncate(normalized, maxLength, '…') : undefined;
}

function formatReminderTime(raw: string): string | undefined {
  if (!raw) return undefined;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return undefined;
  const time = new Intl.DateTimeFormat('en-US', { timeStyle: 'short' }).format(date);
  const day = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' }).format(date);
  return `${time}, ${day}`;
}

function urlActivityDetail(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    const hostname = url.hostname.replace(/^www\./, '');
    const segments = url.pathname.split('/').filter(Boolean);
    const displaySegments = segments
      .map((segment) => {
        try { return decodeURIComponent(segment); } catch { return segment; }
      })
      .slice(0, 3);
    const path = displaySegments.join('/');
    return truncate(path ? `${hostname} / ${path}` : hostname, 72, '…');
  } catch {
    return undefined;
  }
}

type ToolInput = Record<string, unknown>;
type ToolPresentation = (input: ToolInput) => ToolActivity;

function detailText(input: ToolInput, ...keys: string[]): string | undefined {
  return formatActivityDetailText(value(input, ...keys), 64);
}

function fileDetail(input: ToolInput, ...keys: string[]): string | undefined {
  const path = value(input, ...keys).replace(/\\/g, '/').replace(/\/+$/, '');
  return basename(path, path) || undefined;
}

function joinedDetail(...parts: Array<string | undefined>): string | undefined {
  return formatActivityDetailText(parts.filter(Boolean).join(' · '));
}

function fileActivity(verb: 'Read' | 'Write' | 'Edit', desktop?: 'Mac' | 'Windows'): ToolPresentation {
  return (input) => {
    const path = value(input, 'path', 'file_path', 'target_file');
    const fileName = fileDetail(input, 'path', 'file_path', 'target_file');
    if (!desktop) {
      const skillName = skillNameFromPath(path);
      if (skillName) return { action: verb === 'Read' ? 'Load skill' : `${verb} skill`, detail: skillName };
      if (fileName === 'MEMORY.md') return { action: verb === 'Read' ? 'Read memory' : 'Update memory' };
      if (fileName === 'TEAM.md') return { action: verb === 'Read' ? 'Read team context' : 'Update team context' };
    }
    return { action: `${verb} ${desktop ? `${desktop} ` : ''}file`, detail: fileName };
  };
}

/**
 * A leading shell comment is an optional model-authored activity caption:
 *
 *   # Check the production deployment configuration
 *   cat .gitlab-ci.yml
 *
 * Bash ignores it, while the UI can show the intent. Only the first ordinary
 * comment line is used; shebangs and shell directives fall back to the command itself.
 */
function leadingShellComment(command: string): string | undefined {
  for (const line of command.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#!|^#\s*(?:SBATCH|PBS|BSUB|shellcheck|set\b|TODO\b|FIXME\b|NOTE\b|pragma\b|region\b|endregion\b)/i.test(trimmed)) return undefined;
    const match = trimmed.match(/^#\s+(.+)$/);
    return match ? formatActivityDetailText(redactActivityCredentials(match[1]!), 88) : undefined;
  }
  return undefined;
}

function shellActivity(input: ToolInput, desktop?: 'Mac' | 'Windows'): ToolActivity {
  const action = value(input, 'action') || 'exec';
  const terminalActions: Record<string, ToolActivity> = {
    terminal_create: { action: 'Start background task' },
    terminal_list: { action: 'List background tasks' },
    terminal_read: { action: 'Read background output' },
    terminal_write: { action: 'Send background input' },
    terminal_signal: { action: 'Signal background task' },
    terminal_destroy: { action: 'Stop background task' },
  };
  if (Object.hasOwn(terminalActions, action)) {
    const activity = terminalActions[action]!;
    return desktop ? { action: activity.action.replace('background', `${desktop} background`) } : activity;
  }

  const command = value(input, 'command', 'cmd');
  const comment = leadingShellComment(command);
  if (desktop) return { action: `Run ${desktop} command`, detail: comment || command || undefined };
  return { action: comment || command || 'Run command' };
}

function browserActivity(input: Record<string, unknown>): ToolActivity {
  const action = value(input, 'action');
  const params = input.params as Record<string, unknown> | undefined;
  const subAction = params ? value(params, 'action') : '';
  if (action === 'navigate') {
    const labels: Record<string, string> = { goto: 'Open web page', back: 'Go back', reload: 'Reload web page' };
    return { action: labels[subAction] || 'Open web page', detail: params ? urlActivityDetail(value(params, 'url')) : undefined };
  }
  if (action === 'observe') {
    const labels: Record<string, string> = { screenshot: 'Capture page', content: 'Read page content', elements: 'Find page elements', url: 'Read page URL', cookies: 'Read browser cookies' };
    return { action: labels[subAction] || 'Inspect web page' };
  }
  if (action === 'interact') {
    const labels: Record<string, string> = { click: 'Click', type: 'Type', scroll: 'Scroll', hover: 'Hover', press: 'Press key', select: 'Select option' };
    // Interaction payloads often contain typed text, selectors, account names,
    // or page content. Keep collapsed headers action-only except for bounded
    // enum-like values that cannot reveal user input.
    const detail = subAction === 'scroll'
      ? formatActivityDetailText(value(params || {}, 'direction'), 24)
      : subAction === 'press'
        ? formatActivityDetailText(value(params || {}, 'key'), 24)
        : undefined;
    return { action: labels[subAction] || 'Interact with web page', detail };
  }
  if (action === 'page') return { action: ({ list: 'List browser tabs', new: 'Open browser tab', switch: 'Switch browser tab', close: 'Close browser tab' } as Record<string, string>)[subAction] || 'Manage browser tabs', detail: subAction === 'new' && params ? urlActivityDetail(value(params, 'url')) : undefined };
  return { action: ({ dialog: 'Handle browser dialog', cdp: 'Debug web page', status: 'Check browser status', destroy: 'Close browser', request_view: 'Request human browser control' } as Record<string, string>)[action] || 'Use browser' };
}

const label = (action: string, ...keys: string[]): ToolPresentation => (input) => ({
  action,
  detail: detailText(input, ...keys),
});

function actionLabel(input: ToolInput, labels: Readonly<Record<string, string>>, fallback: string): string {
  const key = value(input, 'action');
  return Object.hasOwn(labels, key) ? labels[key]! : fallback;
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim())?.trim() ?? '';
}

function stringList(list: unknown): string[] {
  return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string' && !!entry.trim()) : [];
}

function authActivity(provider: 'Feishu' | 'DingTalk'): ToolPresentation {
  return (input) => {
    const scopes = stringList(input.scopes);
    return {
      action: input.action === 'refresh' ? `Refresh ${provider} token` : `Authorize ${provider}`,
      detail: joinedDetail(detailText(input, 'name'), scopes.length ? `${scopes.length} ${scopes.length === 1 ? 'scope' : 'scopes'}` : undefined),
    };
  };
}

function gitLabActivity(input: ToolInput): ToolActivity {
  const repo = detailText(input, 'repo');
  const ref = detailText(input, 'ref', 'branch');
  const job = detailText(input, 'manualJobName');
  switch (input.action) {
    case 'create_project': return { action: 'Create project', detail: joinedDetail(repo || detailText(input, 'name'), ref) };
    case 'create_mr': {
      const source = detailText(input, 'source');
      const target = detailText(input, 'target');
      return { action: 'Create MR', detail: joinedDetail(repo, source && target ? `${source} → ${target}` : source || target) };
    }
    case 'create_tag': return { action: 'Create tag', detail: joinedDetail(repo, detailText(input, 'tagName', 'tag'), ref) };
    case 'pipeline': return { action: 'Run pipeline', detail: joinedDetail(repo, ref, job) };
    case 'play_pipeline_job': return { action: 'Run pipeline job', detail: joinedDetail(repo, job, typeof input.pipelineId === 'number' ? `#${input.pipelineId}` : undefined) };
    default: return {
      action: actionLabel(input, {
        clone: 'Clone repository', pull: 'Pull changes', push: 'Push changes', update_mr: 'Update MR',
        mr_status: 'Check MR status', mr_detail: 'Read MR details', accept_mr: 'Merge MR',
      }, 'Use GitLab'),
      detail: joinedDetail(repo, ref),
    };
  }
}

const PAPER_QUERY_KEYS = ['query', 'search_query', 'q', 'title', 'doi', 'id', 'paper_id', 'paperId'];

const TOOL_PRESENTATIONS: Readonly<Record<string, ToolPresentation>> = {
  shell: (input) => shellActivity(input),
  mac_shell: (input) => shellActivity(input, 'Mac'),
  win_shell: (input) => shellActivity(input, 'Windows'),
  read: fileActivity('Read'),
  write: fileActivity('Write'),
  edit: fileActivity('Edit'),
  mac_read: fileActivity('Read', 'Mac'),
  mac_write: fileActivity('Write', 'Mac'),
  mac_edit: fileActivity('Edit', 'Mac'),
  win_read: fileActivity('Read', 'Windows'),
  win_write: fileActivity('Write', 'Windows'),
  win_edit: fileActivity('Edit', 'Windows'),
  ls: (input) => ({ action: 'List directory', detail: fileDetail(input, 'path') }),
  mac_ls: (input) => ({ action: 'List Mac directory', detail: fileDetail(input, 'path') }),
  grep: label('Search files', 'pattern', 'query'),
  mac_grep: label('Search Mac files', 'pattern', 'query'),
  win_ls: (input) => ({ action: 'List Windows directory', detail: fileDetail(input, 'path') }),
  win_grep: label('Search Windows files', 'pattern', 'query'),
  win_transfer: (input) => ({
    action: input.direction === 'sandbox_to_win' ? 'Send file to Windows'
      : input.direction === 'win_to_sandbox' ? 'Fetch file from Windows' : 'Transfer file with Windows',
    detail: fileDetail(input, 'source'),
  }),
  mac_transfer: (input) => ({
    action: input.direction === 'sandbox_to_mac' ? 'Send file to Mac'
      : input.direction === 'mac_to_sandbox' ? 'Fetch file from Mac' : 'Transfer file with Mac',
    detail: fileDetail(input, 'source', 'mac_path', 'sandbox_path', 'path'),
  }),
  file_delete: (input) => ({ action: 'Delete file', detail: fileDetail(input, 'path') }),
  fetch_file: (input) => {
    const ref = value(input, 'from');
    const path = /^[a-z0-9-]+:(?!\/\/)/i.test(ref) ? ref.slice(ref.indexOf(':') + 1) : ref.split(/[?#]/, 1)[0];
    const name = fileDetail({ path }, 'path');
    const detail = name && /^https?:\/\//i.test(ref) ? tryDecodeURIComponent(name) : name;
    return { action: 'Copy cross-team file', detail };
  },
  read_share_link: (input) => ({ action: 'Read share link', detail: urlActivityDetail(value(input, 'link'))?.split(' / ')[0] }),
  web_search: label('Search the web', 'query'),
  web_fetch: (input) => ({ action: 'Read web page', detail: urlActivityDetail(value(input, 'url', 'href')) }),
  browser: browserActivity,
  sessions_search: label('Search sessions', 'query'),
  sessions_history: label('Read session history'),
  sessions_list: label('List sessions'),
  spawn_session: label('Create session'),
  chat_search: label('Search chats', 'query'),
  chat_history: label('Read chat history'),
  chat_list: label('List chats'),
  chat_create: label('Create chat', 'title', 'destination'),
  chat_add_member: label('Add chat member', 'userId'),
  org_members: (input) => ({ action: value(input, 'query') ? 'Search organization members' : 'List organization members', detail: detailText(input, 'query') }),
  read_resource: label('Read MCP resource'),
  subagent: (input) => {
    switch (input.action) {
      case 'send': return { action: 'Message subtask', detail: formatActivityDetailText(firstLine(value(input, 'message')), 80) };
      case 'cancel': return { action: 'Cancel subtask' };
      case 'wait': return { action: 'Wait for subtask' };
      default: {
        const task = value(input, 'message', 'task', 'description', 'prompt');
        const count = Array.isArray(input.tasks) ? input.tasks.length : 0;
        return { action: 'Start subtask', detail: task ? formatSubagentTitle({ task: firstLine(task) }) : count > 0 ? `${count} ${count === 1 ? 'task' : 'parallel tasks'}` : undefined };
      }
    }
  },
  suggest_replies: (input) => ({ action: 'Suggest replies', detail: Array.isArray(input.replies) ? `${input.replies.length} replies` : undefined }),
  remind: (input) => ({
    action: actionLabel(input, { delete: 'Delete reminder', list: 'List reminders' }, 'Create reminder'),
    detail: input.action === 'delete' || input.action === 'list' ? undefined : formatReminderTime(value(input, 'time')),
  }),
  send_message: label('Send message'),
  tool_search: label('Search tools'),
  question: label('Ask questions'),
  update_group_chat_title: label('Rename chat', 'title'),
  invoke_routine: label('Invoke routine', 'name', 'routineId', 'topicId'),
  reply_to_source: label('Reply to source'),
  cancel_card: label('Cancel confirmation'),
  mcp_servers: (input) => ({ action: input.action === 'list' ? 'List MCP servers' : 'Update MCP servers' }),
  routine: (input) => ({
    action: actionLabel(input, {
      list: 'List routines', list_roles: 'List routine roles', detail: 'View routine details',
      create: 'Create routine', update: 'Update routine', delete: 'Delete routine',
      follow: 'Follow routine', unfollow: 'Unfollow routine', set_webhook_secret: 'Set webhook secret',
      update_mcp_servers: 'Update routine connections',
    }, 'Manage routine'),
    detail: detailText(input, 'name', 'jobId'),
  }),
  pdf: (input) => ({ action: 'Convert pages to images', detail: fileDetail(input, 'name', 'path', 'source') }),
  office: (input) => ({
    action: actionLabel(input, { parse: 'Read Office document', open: 'Open Office document', add: 'Edit Office document', pack: 'Build Office document' }, 'Process Office document'),
    detail: detailText(input, 'name', 'filename'),
  }),
  image: (input) => ({
    action: actionLabel(input, { generate: 'Generate image', edit: 'Edit image', wechat_screenshot: 'Generate WeChat screenshot' }, 'Process image'),
    detail: input.action === 'wechat_screenshot' && Array.isArray(input.messages) ? `${input.messages.length} messages` : undefined,
  }),
  video: label('Generate video', 'prompt'),
  gitlab: gitLabActivity,
  feishu_request_authorization: authActivity('Feishu'),
  dingtalk_request_authorization: authActivity('DingTalk'),
  feishu_source_history: label('Read Feishu conversation history', 'threadId'),
  feishu_sidebar_share: label('Share to Feishu sidebar', 'title'),
  sub_session: label('Create sub-session', 'task'),
  cron: (input) => ({
    action: actionLabel(input, { list: 'List scheduled tasks', add: 'Schedule task', edit: 'Edit scheduled task', delete: 'Delete scheduled task' }, 'Manage scheduled tasks'),
    detail: detailText(input, 'text', 'cron', 'at', 'jobId'),
  }),
  update_agent_avatar: (input) => ({ action: 'Update agent avatar', detail: fileDetail(input, 'path') }),
  request_session_elevation: label('Request session elevation', 'reason'),
  colab_gpu: (input) => ({
    action: actionLabel(input, { status: 'List Colab GPU leases', refresh: 'Renew Colab GPU lease', release: 'Release Colab GPU lease' }, 'Request Colab GPU lease'),
    detail: detailText(input, 'name', 'leaseId'),
  }),
  request_tools: (input) => ({ action: 'Load tools', detail: joinedDetail(stringList(input.names).join(', '), stringList(input.packs).join(', ')) }),
  loop_large_result: (input) => {
    const lines = input.lines as { offset?: unknown; limit?: unknown } | undefined;
    return {
      action: 'Read large output',
      detail: detailText(input, 'grep') || (typeof lines?.offset === 'number' && typeof lines.limit === 'number'
        ? `Lines ${lines.offset}–${lines.offset + lines.limit - 1}` : undefined),
    };
  },
  pdf_to_images: (input) => ({ action: 'Convert pages to images', detail: fileDetail(input, 'name', 'path', 'file_path', 'url') }),
  image_html: label('Render HTML as image', 'output_path', 'path', 'url'),
  image_generate: label('Generate image', 'prompt'),
  vision_analyze: label('Analyze image', 'query', 'prompt', 'url'),
  read_pdf: (input) => ({ action: 'Read PDF', detail: fileDetail(input, 'name', 'path', 'file_path', 'url') }),
  s2: label('Search Semantic Scholar', ...PAPER_QUERY_KEYS),
  pubmed: label('Search PubMed', ...PAPER_QUERY_KEYS),
  arxiv: label('Search arXiv', ...PAPER_QUERY_KEYS),
  openalex: label('Search OpenAlex', ...PAPER_QUERY_KEYS),
  europepmc: label('Search Europe PMC', ...PAPER_QUERY_KEYS),
  scihub: label('Find paper on Sci-Hub', ...PAPER_QUERY_KEYS),
  medsci: label('Search MedSci', ...PAPER_QUERY_KEYS),
  unpaywall: label('Find open access paper', ...PAPER_QUERY_KEYS),
  firecrawl_search: label('Search sources', ...PAPER_QUERY_KEYS),
  tavily_search: label('Search sources', ...PAPER_QUERY_KEYS),
  semantic_scholar: (input) => ({
    action: actionLabel(input, { detail: 'Read paper details', citations: 'Read paper citations', references: 'Read paper references' }, 'Search papers'),
    detail: detailText(input, ...PAPER_QUERY_KEYS),
  }),
  deploy: (input) => ({
    action: actionLabel(input, { deploy: 'Deploy project', list: 'List projects', info: 'View project details', read: 'Read project file', write: 'Write project file', edit: 'Edit project file', request_grant: 'Request permission' }, 'Manage deployment'),
    detail: joinedDetail(detailText(input, 'name', 'sector'), fileDetail(input, 'file')),
  }),
};

function hasToolPresentation(name: string): boolean {
  return Object.hasOwn(TOOL_PRESENTATIONS, canonicalToolName(name));
}

function getToolActivity(name: string, input: ToolInput): ToolActivity {
  const canonical = canonicalToolName(name);
  if (Object.hasOwn(TOOL_PRESENTATIONS, canonical)) return TOOL_PRESENTATIONS[canonical]!(input);
  const readableName = name.replace(/^mcp__/, '').replace(/__/g, ': ').replace(/_/g, ' ').trim();
  return { action: truncate(readableName ? readableName.charAt(0).toUpperCase() + readableName.slice(1) : 'Tool call', 100, '') };
}

function formatToolActivity(activity: ToolActivity): string {
  return activity.detail ? `${activity.action} · ${activity.detail}` : activity.action;
}

function toolActivityLabel(name: string, input: Record<string, unknown>): string {
  return formatToolActivity(getToolActivity(name, input));
}

function formatActivityTopic(raw: string): string | undefined {
  const normalized = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return undefined;
  const words = normalized.split(' ').filter(Boolean);
  const topic = words.slice(0, 7).join(' ');
  return topic.length > 58 ? `${topic.slice(0, 55).trimEnd()}…` : topic;
}

function withEllipsis(value: string): string {
  const normalized = value.trim().replace(/(?:\.{1,3}|。|…)+$/, '');
  return `${normalized}…`;
}

function progressiveVerb(action: string): string | undefined {
  const replacements: Array<[RegExp, string]> = [
    [/^Read\b/i, 'Reading'],
    [/^Search\b/i, 'Searching'],
    [/^Fetch\b/i, 'Fetching'],
    [/^Copy\b/i, 'Copying'],
    [/^Wait\b/i, 'Waiting'],
    [/^Rename\b/i, 'Renaming'],
    [/^Invoke\b/i, 'Invoking'],
    [/^Set\b/i, 'Setting'],
    [/^Request\b/i, 'Requesting'],
    [/^Authorize\b/i, 'Authorizing'],
    [/^Refresh\b/i, 'Refreshing'],
    [/^Message\b/i, 'Messaging'],
    [/^Add\b/i, 'Adding'],
    [/^Share\b/i, 'Sharing'],
    [/^Render\b/i, 'Rendering'],
    [/^Load\b/i, 'Loading'],
    [/^Edit\b/i, 'Editing'],
    [/^Write\b/i, 'Writing'],
    [/^Create\b/i, 'Creating'],
    [/^Update\b/i, 'Updating'],
    [/^Delete\b/i, 'Deleting'],
    [/^Send\b/i, 'Sending'],
    [/^Call\b/i, 'Calling'],
    [/^Reply\b/i, 'Replying'],
    [/^Cancel\b/i, 'Canceling'],
    [/^Manage\b/i, 'Managing'],
    [/^Generate\b/i, 'Generating'],
    [/^Build\b/i, 'Building'],
    [/^Open\b/i, 'Opening'],
    [/^Analyze\b/i, 'Analyzing'],
    [/^Convert\b/i, 'Converting'],
    [/^Run\b/i, 'Running'],
    [/^Start\b/i, 'Starting'],
    [/^List\b/i, 'Listing'],
    [/^Inspect\b/i, 'Inspecting'],
    [/^Find\b/i, 'Finding'],
    [/^Click\b/i, 'Clicking'],
    [/^Type\b/i, 'Typing'],
    [/^Scroll\b/i, 'Scrolling'],
    [/^Press\b/i, 'Pressing'],
    [/^Select\b/i, 'Selecting'],
    [/^Switch\b/i, 'Switching'],
    [/^Close\b/i, 'Closing'],
    [/^Check\b/i, 'Checking'],
    [/^View\b/i, 'Viewing'],
    [/^Use\b/i, 'Using'],
    [/^Process\b/i, 'Processing'],
    [/^Present\b/i, 'Presenting'],
  ];
  for (const [pattern, replacement] of replacements) {
    if (pattern.test(action)) return action.replace(pattern, replacement);
  }
  return undefined;
}

function shellCurrentActivity(input: Record<string, unknown>): string {
  const action = value(input, 'action') || 'exec';
  const terminalActions: Record<string, string> = {
    terminal_create: 'Starting background task',
    terminal_list: 'Listing background tasks',
    terminal_read: 'Reading background output',
    terminal_write: 'Sending background input',
    terminal_signal: 'Signaling background task',
    terminal_destroy: 'Stopping background task',
  };
  if (Object.hasOwn(terminalActions, action)) return withEllipsis(terminalActions[action]!);

  return shellCommandPreview(input) || 'Running command…';
}

function browserCurrentActivity(input: Record<string, unknown>): string {
  const action = value(input, 'action');
  const params = input.params as Record<string, unknown> | undefined;
  const subAction = params ? value(params, 'action') : '';
  const detail = params ? urlActivityDetail(value(params, 'url')) : undefined;
  if (action === 'navigate' && subAction === 'goto') return withEllipsis(detail ? `Opening ${detail}` : 'Opening web page');
  if (action === 'page' && subAction === 'new') return withEllipsis(detail ? `Opening ${detail}` : 'Opening browser tab');
  const activity = getToolActivity('browser', input);
  return withEllipsis(progressiveVerb(activity.action) || 'Using browser');
}

/** Format live tool activity. Timeline publications do not change the activity bar. */
export function formatCurrentToolActivity(name: unknown, rawInput?: unknown): string | undefined {
  const canonical = typeof name === 'string' ? canonicalToolName(name) : '';
  if (canonical === 'send_message') return;
  const input = normalizeInput(canonical, rawInput);
  if (canonical === 'shell') return shellCurrentActivity(input);
  if (canonical === 'mac_shell' || canonical === 'win_shell') {
    const desktop = canonical === 'mac_shell' ? 'Mac' : 'Windows';
    const activity = shellActivity(input, desktop);
    const caption = leadingShellComment(value(input, 'command', 'cmd'));
    const action = progressiveVerb(activity.action) || `Running ${desktop} command`;
    return withEllipsis(caption && activity.action === `Run ${desktop} command` ? `${action} · ${caption}` : action);
  }
  if (canonical === 'browser') return browserCurrentActivity(input);
  if (!hasToolPresentation(canonical)) return 'Working…';

  const activity = getToolActivity(canonical, input);
  const detail = activity.detail ? formatActivityDetailText(activity.detail, 64) : undefined;
  if (canonical === 'web_search') return withEllipsis(detail ? `Searching for ${detail}` : 'Searching the web');
  if (canonical === 'web_fetch') return withEllipsis(detail ? `Fetching ${detail}` : 'Fetching web page');
  if (canonical === 'sessions_search' || canonical === 'chat_search') {
    const topic = formatActivityTopic(value(input, 'query'));
    const noun = canonical === 'chat_search' ? 'chats' : 'sessions';
    return withEllipsis(topic ? `Searching ${noun} for ${topic}` : `Searching ${noun}`);
  }

  const progressive = progressiveVerb(activity.action);
  return progressive ? withEllipsis(detail ? `${progressive} · ${detail}` : progressive) : 'Working…';
}

// ACP preview rules ported from nia-teams/packages/server/src/agent/agy-sandbox.ts.
function compactActivity(value: string): string {
  const line = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  const characters = Array.from(line);
  return characters.length > 96 ? `${characters.slice(0, 95).join('').trimEnd()}…` : line;
}

// A shell word can have adjacent quoted and unquoted segments. Also consume an
// unterminated quote to the end of the displayed line (e.g. a multiline value).
const SHELL_WORD = String.raw`(?:"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)|\\.|[^\s"'\\;&|<>])+`;
const SECRET_ASSIGNMENT = new RegExp(String.raw`(?<![\w-])([\w-]*(?:key|token|secret|password|passwd|credential)[\w-]*)=${SHELL_WORD}`, 'gi');
const BEARER_CREDENTIAL = new RegExp(String.raw`\bBearer\s+${SHELL_WORD}`, 'gi');

function redactActivityCredentials(value: string): string {
  // Normalize before redaction, then truncate only the redacted output.
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\t/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    // Keep the header name but omit the rest of the line rather than guessing
    // where an Authorization value or its shell quoting ends.
    .replace(/\bauthorization\s*:.*/gi, 'Authorization: [redacted]')
    .replace(/\b((?:https?|mongodb(?:\+srv)?):\/\/)[^/?#\s]+@/gi, '$1[redacted]@')
    .replace(BEARER_CREDENTIAL, 'Bearer [redacted]')
    .replace(SECRET_ASSIGNMENT, '$1=[redacted]');
}

function shellCommandPreview(input: ToolInput): string {
  const caption = (text: string) => compactActivity(`${text.trim().replace(/[.!?…。！？]+$/u, '').trimEnd()}…`);
  const description = value(input, 'description');
  if (description) return caption(redactActivityCredentials(description.replace(/\s+/g, ' ')));

  const command = value(input, 'command');
  const firstLine = command.split(/[\r\n\u2028\u2029]/).find(line => line.trim()) ?? '';
  const comment = leadingShellComment(firstLine);
  if (comment) return caption(comment);
  return compactActivity(redactActivityCredentials(firstLine).trim());
}

function nativeToolName(name: string): string | undefined {
  const canonical = canonicalToolName(name);
  return hasToolPresentation(canonical) ? canonical : undefined;
}

function redactInput(input: ToolInput): ToolInput {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key,
    typeof value === 'string' ? value.split(/(\r\n|[\n\r\u2028\u2029])/).map(redactActivityCredentials).join('') : value,
  ]));
}

export function acpToolActivity(update: Record<string, unknown>): string | undefined {
  // Completed tools give way to the next thought/tool, not a flash of an idle label.
  if (typeof update.status === 'string' && ['completed', 'failed', 'cancelled'].includes(update.status)) return;
  const input = record(update.rawInput) ?? {};
  const rawTool = value(input, 'tool', 'toolName', 'tool_name', 'name');
  const server = value(input, 'server', 'serverName') || value(update, 'server', 'serverName');
  const rawTitle = value(update, 'title');
  const mcpTitle = rawTitle.match(/^MCP Tool(?:\s+([\s\S]+)|$)/i);
  const explicitName = value(update, 'name');
  const nameHint = rawTool || explicitName || mcpTitle?.[1] || '';
  const niaMcp = server ? /^nia(?:[-_]teams|_deferred)?$/i.test(server) : NIA_TOOL_PREFIX.test(nameHint);
  if (niaMcp) {
    // MCP names must match the catalog directly, without harness aliases.
    const catalogName = nameHint.replace(NIA_TOOL_PREFIX, '');
    if (Object.hasOwn(TOOL_PRESENTATIONS, catalogName)) {
      const args = record(input.arguments ?? input.args) ?? input;
      return formatCurrentToolActivity(catalogName, catalogName === 'shell' ? args : redactInput(args));
    }
    return 'Working…';
  }
  if (server || mcpTitle || /^mcp__/i.test(nameHint)) return 'Working…';
  if ([nameHint, rawTitle].some(name => canonicalToolName(name) === 'send_message')) return;

  const shellInput = normalizeInput('shell', input);
  const command = value(shellInput, 'command');
  const titleKey = toolNameKey(rawTitle);
  const kindKey = typeof update.kind === 'string' ? toolNameKey(update.kind) : '';
  const toolFromTitle = nativeToolName(titleKey);
  const toolFromKind = nativeToolName(kindKey);
  const toolFromName = explicitName ? nativeToolName(explicitName) : undefined;
  const name = command || toolFromKind === 'shell' || toolFromTitle === 'shell' || toolFromName === 'shell'
    ? 'shell' : toolFromTitle ?? toolFromName ?? toolFromKind ?? (kindKey || titleKey || explicitName);
  if (!name) return;

  const title = compactActivity(redactActivityCredentials(rawTitle.replace(/\s+/g, ' ')));
  const genericLabel = formatCurrentToolActivity(name);
  if (!genericLabel) return;
  const specificTitle = title && titleKey !== kindKey && !toolFromTitle && titleKey !== toolNameKey(genericLabel)
    && (!hasToolPresentation(name) || titleKey !== toolNameKey(toolActivityLabel(name, {})));
  if (name === 'shell') return shellCommandPreview(shellInput) || (specificTitle ? title : genericLabel);

  const label = formatCurrentToolActivity(name, redactInput(input));
  if (!label) return;
  return specificTitle && (label === 'Working…' || label === genericLabel) ? title : compactActivity(label);
}
