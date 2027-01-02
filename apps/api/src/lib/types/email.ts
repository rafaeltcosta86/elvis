export interface NormalizedEmail {
  id: string;
  from: string;
  /** Nome de exibição do remetente (ex.: "Privalia"), quando houver. */
  fromName?: string;
  subject: string;
  receivedAt: string; // ISO string
  isReply: boolean;
  snippet: string;
}
