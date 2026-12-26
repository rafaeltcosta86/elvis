/**
 * Frontmatter YAML mínimo para os arquivos que o Elvis e o Claude Duet trocam em `_Elvis`
 * (só pares `chave: valor` numa linha). Não é um parser YAML completo: serve aos arquivos
 * de fila e de resultado, que têm formato fixo.
 */

export type Frontmatter = Record<string, string | null>;

export interface ParsedDoc {
  data: Frontmatter;
  body: string;
}

function parseValue(raw: string): string | null {
  const value = raw.trim();
  if (value === '' || value === 'null' || value === '~') return null;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

export function parseFrontmatter(text: string): ParsedDoc {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { data: {}, body: normalized };
  const end = normalized.indexOf('\n---', 4);
  if (end === -1) return { data: {}, body: normalized };
  const block = normalized.slice(4, end);
  const afterFence = normalized.indexOf('\n', end + 4);
  const body = afterFence === -1 ? '' : normalized.slice(afterFence + 1);
  const data: Frontmatter = {};
  for (const line of block.split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/.exec(line);
    if (match) data[match[1]] = parseValue(match[2]);
  }
  return { data, body };
}

/** Valor sempre entre aspas duplas (JSON é YAML válido), para nenhum texto virar estrutura. */
function serializeValue(value: string | null): string {
  if (value === null) return 'null';
  return JSON.stringify(value.replace(/[\r\n]+/g, ' '));
}

export function serializeFrontmatter(data: Frontmatter, body: string): string {
  const lines = Object.entries(data).map(([key, value]) => `${key}: ${serializeValue(value)}`);
  return `---\n${lines.join('\n')}\n---\n${body}`;
}
