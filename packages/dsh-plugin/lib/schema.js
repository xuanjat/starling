/** 工具参数与输出共用的 JSON Schema 片段。只用 DSH 宿主支持的受限子集（见 NOTES-API.md §output.schema）。 */
export const TYPES = ['ask', 'reply', 'note', 'data', 'ack', 'task', 'card'];
export const DEFAULT_CAPS = ['sessions.deliver', 'sessions.create'];

/** DSH assertToolDefinition 允许的 schema 关键字。 */
export const RESTRICTED_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples',
]);
export const RESTRICTED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

/**
 * 校验 schema 只用了受限子集（测试与自检用）。返回问题列表，空数组即合规。
 * 规则：关键字白名单；type 取值白名单；required 的每项必须出现在同层 properties。
 */
export function restrictedSchemaIssues(schema, path = '$', out = []) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return out;
  for (const key of Object.keys(schema)) {
    if (!RESTRICTED_KEYWORDS.has(key)) out.push(path + '.' + key + ' 不在允许的关键字内');
  }
  if (schema.type !== undefined && !RESTRICTED_TYPES.has(schema.type)) out.push(path + '.type=' + schema.type + ' 不在允许的类型内');
  if (schema.oneOf !== undefined) {
    if (!Array.isArray(schema.oneOf) || !schema.oneOf.length) out.push(path + '.oneOf 必须为非空数组');
    else schema.oneOf.forEach((s, i) => restrictedSchemaIssues(s, path + '.oneOf[' + i + ']', out));
  }
  if (schema.properties !== undefined) {
    if (schema.properties === null || typeof schema.properties !== 'object') out.push(path + '.properties 必须为对象');
    else for (const [k, v] of Object.entries(schema.properties)) restrictedSchemaIssues(v, path + '.properties.' + k, out);
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) out.push(path + '.required 必须为数组');
    else {
      const props = schema.properties || {};
      for (const r of schema.required) if (!(r in props)) out.push(path + '.required 含未知属性 ' + r);
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') out.push(path + '.additionalProperties 只允许布尔值');
  if (schema.items !== undefined) restrictedSchemaIssues(schema.items, path + '.items', out);
  return out;
}

const str = (description, extra) => ({ type: 'string', description, ...(extra || {}) });
const int = (description, extra) => ({ type: 'integer', description, ...(extra || {}) });
const bool = (description, extra) => ({ type: 'boolean', description, ...(extra || {}) });

/** 信封公共参数（starling_send／starling_request／starling_task 共用）。 */
export const ENVELOPE_PARAMS = {
  to: str('目标机器名；也可写 role:<角色> 或 cap:<能力>（与 to_role 至少给一个，缺省按 to_role 解析）'),
  to_role: str('目标角色，默认 general'),
  type: str('信封类型', { enum: TYPES }),
  subject: str('主题，≤120 字'),
  body: str('正文，≤2048 字节；不要放凭据'),
  file: str('本机文件绝对路径：给了 file 就由守护进程复制进出站载荷区并生成 data 指针，对端经链路自动拉取文件本体（与 pointer 二选一；type 自动为 data）'),
  pointer: {
    type: 'object',
    description: '大数据指针（三字段都必填）：正文之外的数据位置线索；对端收到 data 指针后会经 SL/1 链路自动拉取文件本体（只允许拉取发送方出站载荷区内的文件）',
    properties: { path: str('文件路径或 URI'), sha256: str('内容 sha256'), bytes: int('字节数') },
    required: ['path', 'sha256', 'bytes'],
  },
  task: {
    type: 'object',
    description: 'type=task 时的任务体',
    properties: {
      title: str('任务标题'),
      prompt: str('给对端 agent 的提示词，≤8192 字节'),
      priority: str('优先级', { enum: ['low', 'normal', 'high'] }),
      reply_by: str('要求回复的截止时间，ISO 8601'),
    },
    required: ['title', 'prompt'],
  },
  re: str('reply／ack 必填：所回复的信封 mid'),
  ttl_s: int('存活秒数，1～2592000'),
  priority: str('排队优先级', { enum: ['low', 'normal', 'high'] }),
};

/** 宽松输出 schema：只约束 ok 字段，其余字段自由（宿主会按 output.schema 校验返回值，不能写严）。 */
export function looseOutput(description) {
  return {
    schema: { type: 'object', description, properties: { ok: { type: 'boolean', description: '是否成功' }, error: str('失败时的错误码') }, required: ['ok'] },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  };
}

export const BOOL = bool;
