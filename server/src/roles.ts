export type Cap = 'text' | 'json' | 'search' | 'long';
export type Role = 'triage' | 'plan' | 'research' | 'extract' | 'write' | 'verify' | 'proactive';

export const CAP_LABEL: Record<Cap, string> = {
  text: '文章', json: '構造化した出力', search: 'Web検索', long: '長い入力',
};

export const ROLES: Record<Role, { label: string; use: string; needs: Cap[] }> = {
  triage:    { label: '振り分け・即答', use: '依頼の大きさの判定と、ひとことへの即答', needs: ['text'] },
  plan:      { label: '計画', use: '目標札の案、節目、条件変更の波及', needs: ['json'] },
  research:  { label: '調査', use: '検索して対象の情報源を集める', needs: ['search'] },
  extract:   { label: '読み取り', use: '取得したページから値と抜粋を抜く', needs: ['json', 'long'] },
  write:     { label: '執筆', use: '文書・報告文を書く', needs: ['text'] },
  verify:    { label: '照合', use: '値と根拠の突き合わせ', needs: ['json'] },
  proactive: { label: '先回り', use: '提案の候補づくり', needs: ['json'] },
};
export const ROLE_IDS = Object.keys(ROLES) as Role[];

export function missingCaps(role: Role, caps: Cap[]): Cap[] {
  return ROLES[role].needs.filter(c => !caps.includes(c));
}

export const PROVIDER_KINDS = {
  openai:    { label: 'OpenAI',   baseUrl: 'https://api.openai.com',               nativeSearch: true  },
  anthropic: { label: 'Claude',   baseUrl: 'https://api.anthropic.com',            nativeSearch: true  },
  gemini:    { label: 'Gemini',   baseUrl: 'https://generativelanguage.googleapis.com', nativeSearch: true },
  deepseek:  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com',             nativeSearch: false },
  custom:    { label: '任意のモデル（OpenAI互換）', baseUrl: '',                   nativeSearch: false },
} as const;
export type ProviderKind = keyof typeof PROVIDER_KINDS | 'fake';
