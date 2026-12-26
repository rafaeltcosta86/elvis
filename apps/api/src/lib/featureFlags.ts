/**
 * Leitura do Outlook Mail (conta corporativa M365 via Microsoft Graph).
 * Desligada por padrão (decisão do dono em 2026-12-26: o Elvis não deve ler o
 * e-mail corporativo por enquanto). Só liga com OUTLOOK_MAIL_ENABLED=true.
 * O calendário Outlook não é afetado por esta flag.
 */
export function isOutlookMailEnabled(): boolean {
  return process.env.OUTLOOK_MAIL_ENABLED === 'true';
}

export const OUTLOOK_MAIL_DISABLED_MESSAGE =
  'Outlook Mail desativado: o Elvis não lê nem envia e-mail corporativo. Para religar, defina OUTLOOK_MAIL_ENABLED=true no .env.prod.';
