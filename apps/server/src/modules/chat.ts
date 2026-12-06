/**
 * 聊天内容安全（PRD FR-SOC-04）：敏感词与联系方式一律替换为 ***。
 * 这是启发式预筛，不是合规判定；真正的词库应由运营配置下发。
 */

const PROFANITY = [
  '傻逼',
  '煞笔',
  '沙比',
  '他妈',
  '操你',
  '草泥马',
  '滚蛋',
  '垃圾玩家',
  'fuck',
  'shit',
  'bitch',
  'asshole',
];

const CONTACT_PATTERNS: RegExp[] = [
  /https?:\/\/\S+/gi,
  /www\.\S+/gi,
  /(?:微信|wechat|vx|wx)\s*[:：]?\s*[\w-]{4,}/gi,
  /(?:qq|扣扣)\s*[:：]?\s*\d{5,}/gi,
  /\b1[3-9]\d{9}\b/g,
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface SanitizeResult {
  text: string;
  /** 是否发生了替换（前端可据此提示"内容已过滤"） */
  filtered: boolean;
}

export function sanitizeChat(raw: string, maxLength = 120): SanitizeResult {
  let text = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLength);

  let filtered = false;

  for (const word of PROFANITY) {
    const re = new RegExp(escapeRegExp(word), 'gi');
    if (re.test(text)) {
      filtered = true;
      text = text.replace(re, '***');
    }
  }

  for (const pattern of CONTACT_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    if (re.test(text)) {
      filtered = true;
      text = text.replace(re, '***');
    }
  }

  return { text, filtered };
}

/** 服务端下发的快捷短语（前端也可以自带一份，以服务端为准） */
export const QUICK_PHRASES = ['GG', '好牌', 'Nice hand', '这把稳了', '再来一手'];
export const QUICK_EMOJI = ['👍', '😄', '😭', '🔥', '🎉', '🃏'];
