export const digits = (val = '') => String(val).split('@')[0].split(':')[0].replace(/\D/g, '');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export const toInt = (v, d = 0) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : d;
};

/**
 * Formate chaque ligne non vide en gras WhatsApp (*texte*).
 * Retire les astérisques internes susceptibles de casser le rendu gras sur WhatsApp.
 */
export function formatWhatsAppBold(text) {
  if (text === null || text === undefined) return '';
  const str = String(text);
  if (!str.trim()) return str;

  return str
    .split('\n')
    .map((line) => {
      const m = line.match(/^(\s*)(.*?)(\s*)$/);
      const indent = m?.[1] || '';
      const core = (m?.[2] || '').replace(/\*/g, '').trim();
      if (!core) return '';
      return `${indent}*${core}*`;
    })
    .join('\n');
}

/**
 * Extrait un objet JSON même si le modèle l'entoure de backticks ou de texte parasite.
 */
export function safeJson(text) {
  if (!text) return null;
  const clean = String(text).replace(/```(?:json)?|```/gi, '').trim();
  try {
    return JSON.parse(clean);
  } catch {
    const first = clean.indexOf('{');
    const last = clean.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(clean.slice(first, last + 1));
      } catch {
        // ignore
      }
    }
    return null;
  }
}
