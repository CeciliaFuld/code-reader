import workbuddyFamilies from '../../profiles/workbuddy-model-families.json';

export function isChineseWorkBuddyModel(model: string): boolean {
  const id = model.toLowerCase();
  return workbuddyFamilies.some(family => id.startsWith(family) &&
    (id.length === family.length || /^[0-9._:/-]/.test(id.slice(family.length))));
}

export type Route = 'official' | 'relay';
export type Choice =
  | { provider: 'qoder' | 'deepseek'; route: Route; model: string }
  | { provider: 'api'; route: string; model: string }
  | { provider: 'workbuddy'; route: 'cn' | 'global'; model: string };
// WorkBuddy 国内与国际分别使用各自的登录和积分。

export interface Selection {
  root: string;
  path: string;
  language: string;
  startLine: number;
  endLine: number;
  fileHash: string;
  gitHead: string | null;
  dirty: boolean;
  snapshot: string;
  question: string;
}

export interface FileTarget { root: string; path: string }
export interface SourceRef { path: string; startLine: number; endLine: number; role: string }
export interface ContextPackage {
  projectId: string;
  scope: string | null;
  sources: SourceRef[];
  warnings: string[];
  sessionId?: string;
  conversationId?: string;
}
export interface IndexReport {
  projectId: string;
  files: number;
  symbols: number;
  skipped: number;
  truncated: boolean;
  mapPath: string;
  durationMs: number;
  warnings: string[];
}
export interface Quote {
  provider: Choice['provider'];
  route: string;
  model: string;
  estimatedInputTokens: number;
  maxOutputTokens: number;
  estimatedMaxCost: number | null;
  currency: string | null;
  requiresConfirmation: boolean;
  mustConfirm?: boolean;
  note: string;
}
export interface ApprovalRequired { requestId: string; quote: Quote; choice: Choice }
export interface Quiz { question: string; concepts: string[]; sessionId?: string }
export interface RequestUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheHitTokens?: number | null;
  cacheMissTokens?: number | null;
  credits?: number | null;
  modelUsage?: Record<string, { credits?: number | null; originalCredits?: number | null; inputTokens?: number | null; outputTokens?: number | null }>;
  cost?: number | null;
  currency?: string | null;
  known?: boolean;
}
export interface Done {
  usage?: RequestUsage | null;
  sessionId?: string;
  conversationId?: string;
  status: string;
  saved?: boolean;
  quizError?: string;
  correct?: boolean | null;
  frameworkPath?: string | null;
  // 项目总览已生成但知识框架/记忆摘录未写入时，由后台在 done 中带回，不能被“已保存”文案覆盖。
  frameworkError?: string | null;
  memoryError?: string | null;
}
export interface Reveal { answer: string; rubric: string | string[] }
export interface HistoryItem extends FileTarget {
  id: string;
  conversationId: string;
  fileHash?: string;
  dirty?: boolean;
  startLine: number;
  endLine: number;
  currentPath?: string;
  gradeStatus?: 'running' | 'completed' | 'cancelled' | 'failed';
  usage?: RequestUsage | null;
  gradeUsage?: RequestUsage | null;
  question?: string;
  body: string;
  quiz: Quiz | null;
  feedback: string | null;
  studentAnswer?: string | null;
  answered?: boolean;
  revealed?: boolean;
  created?: string;
  sources?: SourceRef[];
  warnings?: string[];
  choice: Choice;
  status: string;
  correct?: boolean | null;
}
export interface TeachingOptions {
  syntax: 'auto' | 'detailed' | 'off';
  quiz: boolean;
  syntaxQuiz?: boolean;
  logicQuiz?: boolean;
  language: 'zh' | 'en';
  task: string;
}
export const defaultTeaching: TeachingOptions = { syntax: 'auto', quiz: true, syntaxQuiz: false, logicQuiz: true, language: 'zh', task: 'logic' };

export interface Conversation extends FileTarget {
  id: string;
  title: string;
  archived: boolean;
  draft: string;
  teaching?: TeachingOptions;
  updated: string;
  turns: HistoryItem[];
  turnCount?: number;
  hasMore?: boolean;
}
export interface ConversationSummary extends FileTarget {
  id: string;
  title: string;
  archived: boolean;
  updated: string;
  turnCount: number;
}
export interface ConversationList { items: ConversationSummary[]; hasMore: boolean }

export interface RouteConfig {
  thinkingEffort?: 'none' | 'low' | 'high' | 'max';
  allowUnknownPricing?: boolean;
  baseUrl: string;
  model: string;
  inputPerMillion: number | null;
  outputPerMillion: number | null;
  // 缓存命中单价为可选项；未配置时后台按原保守口径估算，不影响模型是否可选。
  cacheHitPerMillion?: number | null;
  currency: string;
  omitStreamOptions?: boolean;
  modelPrices?: Record<string, { inputPerMillion: number | null; outputPerMillion: number | null; cacheHitPerMillion?: number | null }>;
}
export interface ApiConnection extends RouteConfig {
  models?: string[];
  id: string;
  name: string;
  protocol: 'chatCompletions' | 'responses' | 'anthropic';
}
export type ProjectPolicy = 'normal' | 'officialOnly' | 'localOnly';
export interface Config {
  qoderPath: string;
  qoderRegion: string;
  qoderModel: string;
  routes: Record<Route, RouteConfig>;
  projectPolicies: Record<string, ProjectPolicy>;
  dailyLimit: number | null;
  monthlyLimit: number | null;
  maxOutputTokens: number;
  connections?: ApiConnection[];
  roleBindings?: { project: Choice | null; daily: Choice | null };
  workbuddy?: {enabled:boolean;autoCheckin:boolean;dshDataDir:string};
}
export function pricedModels(config: Config | undefined, choice: Pick<Choice, 'provider' | 'route'>): string[] {
  const route = choice.provider === 'api' ? config?.connections?.find(item => item.id === choice.route) :
    config?.routes[choice.route as Route];
  if (!route?.baseUrl || (!route.currency && !route.allowUnknownPricing)) return [];
  const mapped = route.modelPrices ?? {};
  const listed = choice.provider === 'api' ? (route as ApiConnection).models ?? [] : [];
  return [...new Set([route.model, ...Object.keys(mapped), ...(route.allowUnknownPricing ? listed : [])])].filter(model => {
    const price = Object.hasOwn(mapped, model) ? mapped[model] : model === route.model ? route : undefined;
    return Boolean(model && (route.allowUnknownPricing || price && typeof price.inputPerMillion === 'number' && typeof price.outputPerMillion === 'number'));
  });
}
export function pricedModel(config: Config | undefined, choice: Pick<Choice, 'provider' | 'route'> & { model?: string }): string {
  const models = pricedModels(config, choice);
  return choice.model ? models.includes(choice.model) ? choice.model : '' : models[0] || '';
}

export function thinkingLabel(config: Config | undefined, choice: Choice): string {
  if (choice.provider !== 'deepseek') return '';
  const effort = config?.routes[choice.route].thinkingEffort || 'none';
  return { none: '关闭思考', low: '低强度思考', high: '高强度思考', max: '最高强度思考' }[effort];
}

export interface Settings { config: Config; keyStatus: Record<string, boolean>; teachingCapabilities?: { quizTypes: boolean } }
export interface Models {
  qoder: string[];
  qoderDetails?: Array<{id:string;name:string;creditMultiplier:number|null;isFree:boolean|null}>;
  workbuddy?: Record<string, Array<{id:string;name:string;creditMultiplier:number|null}>>;
  official: string[];
  relay: string[];
  warnings: string[];
  connections?: Array<Pick<ApiConnection, 'id' | 'name' | 'protocol'> & { models: string[] }>;
}
export interface QoderManual {
  plan: string;
  planUsed: number | null;
  planTotal: number | null;
  addOnUsed: number | null;
  addOnTotal: number | null;
}
export interface Usage {
  qoder: (QoderManual & { source: string; timestamp: string; planRemaining?: number | null; addOnRemaining?: number | null; orgRemaining?: number | null }) | null;
  qoderError?: string;
  ledger: {
    month: string;
    timezone: string;
    entries: Array<{ provider: string; route: string; unit: string; spent: number; unknownRequests: number; reserved: number }>;
    byModel?: Array<{provider:string;route:string;model:string;unit:string;spent:number;unknownRequests:number}>;
    scope: string;
  };
}

export type Tab = 'read' | 'history' | 'usage' | 'settings' | 'project';
export interface ProjectSummary {
  root: string;
  body: string;
  status: string;
  running: boolean;
  quoteInfo?: string;
  frameworkPath?: string;
}
export interface PanelTurn extends HistoryItem { solution?: Reveal }
export interface PanelState {
  summary?: ProjectSummary;
  confirmBeforeSend?: boolean;
  requestInfo?: string;
  tab: Tab;
  root: string;
  file?: FileTarget;
  key?: string;
  changing?: boolean;
  conversation?: Omit<Conversation, 'turns'> & { turns: PanelTurn[] };
  loading?: boolean;
  draft: string;
  draftEdit: number;
  reference?: FileTarget & SourceRef;
  active?: { id: string; file: FileTarget; status: string; ending: boolean };
  live?: PanelTurn;
  busy: boolean;
  status: string;
  error: string;
  backendIssue?: string;
  reconnecting?: boolean;
  index?: IndexReport;
  history?: ConversationList;
  projectPolicy?: ProjectPolicy;
  choice: Choice;
  settings?: Settings;
  models?: Models;
  usage?: Usage;
}

export interface Reply { id: string; type: string; data: unknown }
export interface Startup { protocol: 1; port: number; token: string }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseStartup(line: string): Startup {
  try {
    const value: unknown = JSON.parse(line);
    if (record(value) && value.protocol === 1 && typeof value.port === 'number' &&
        Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 &&
        typeof value.token === 'string' && /^[A-Za-z0-9_.~-]{16,256}$/.test(value.token)) {
      return { protocol: 1, port: value.port, token: value.token };
    }
  } catch {
    // 启动行携带令牌，解析错误不能回显原文。
  }
  throw new Error('后台启动响应无效，请确认扩展与后台使用同一协议版本。');
}

export function parseReply(raw: string): Reply | undefined {
  const value: unknown = JSON.parse(raw);
  if (!record(value) || typeof value.id !== 'string' || typeof value.type !== 'string') return;
  return { id: value.id, type: value.type, data: value.data };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function choiceLabel(choice: Choice, connections?: ApiConnection[]): string {
  if (choice.provider === 'qoder') return 'Qoder CLI';
  if (choice.provider === 'workbuddy') return choice.route === 'cn' ? 'WorkBuddy 国内版' : 'WorkBuddy 国际版';
  if (choice.provider === 'api') return connections?.find(connection => connection.id === choice.route)?.name || choice.route;
  return choice.route === 'relay' ? 'DeepSeek 中转' : 'DeepSeek 官方';
}
