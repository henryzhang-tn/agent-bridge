// Drop complete messages matching common credential or private markup patterns.
export function publicText(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  if (/<\/?(?:think|analysis|reasoning|system|tool_call|tool_result|environment_context|developer_message|developer_instructions|oai-mem-citation|codex_delegation)\b|BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA|ASIA|AIza|xox[baprs]-|Bearer\s+)[\w./+-]{5,}|(?:passw(?:or)?d|secret|api[_-]?key|authorization|token|cookie)["']?\s*[:=]|[a-z]+:\/\/[^\s/]*@|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\x1b|[\u202a-\u202e\u2066-\u2069]/i.test(text)) {
    return '〔可能含敏感信息或内部内容，已隐藏〕';
  }
  return text.trim().slice(0, 12000) + (text.trim().length > 12000 ? '\n〔仅展示前 12000 字符〕' : '');
}
