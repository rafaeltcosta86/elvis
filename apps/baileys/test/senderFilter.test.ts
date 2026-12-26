import { describe, it, expect } from 'vitest';
import { classifyIncoming, phoneFromJid, samePhone, type FilterConfig } from '../src/senderFilter';

const OWNER = '5541991352141';
const cfg: FilterConfig = {
  ownerPhone: OWNER,
  selfChatJid: `${OWNER}@s.whatsapp.net`,
  commandGroupJid: '120363000000000000@g.us',
};

describe('phoneFromJid', () => {
  it('extrai número de JID de telefone, ignorando :device', () => {
    expect(phoneFromJid('5541991352141:12@s.whatsapp.net')).toBe('5541991352141');
  });
  it('retorna null para @lid e grupos', () => {
    expect(phoneFromJid('123456789@lid')).toBeNull();
    expect(phoneFromJid('1203@g.us')).toBeNull();
    expect(phoneFromJid(undefined)).toBeNull();
  });
});

describe('samePhone', () => {
  it('tolera o 9º dígito brasileiro', () => {
    expect(samePhone('5541991352141', '554191352141')).toBe(true);
  });
  it('não confunde números diferentes nem prefixos', () => {
    expect(samePhone('5541991352141', '55419913521419')).toBe(false);
    expect(samePhone('5541991352141', '5511991352141')).toBe(false);
    expect(samePhone('', OWNER)).toBe(false);
  });
});

describe('classifyIncoming — DMs (#106 / segurança)', () => {
  it('DM de estranho NÃO é comando do dono', () => {
    const r = classifyIncoming({ remoteJid: '5511988887777@s.whatsapp.net', fromMe: false }, cfg);
    expect(r).toEqual({ kind: 'contact', phone: '5511988887777', jid: '5511988887777@s.whatsapp.net' });
  });

  it('DM @lid de estranho sem PN resolvido não é comando', () => {
    const r = classifyIncoming({ remoteJid: '99999@lid', fromMe: false }, cfg);
    expect(r.kind).toBe('contact');
  });

  it('DM @lid de estranho com PN alternativo de outro número não é comando', () => {
    const r = classifyIncoming(
      { remoteJid: '99999@lid', remoteJidAlt: '5511988887777@s.whatsapp.net', fromMe: false },
      cfg,
    );
    expect(r).toMatchObject({ kind: 'contact', phone: '5511988887777' });
  });

  it('DM do dono por JID de telefone é comando', () => {
    const r = classifyIncoming({ remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false }, cfg);
    expect(r).toEqual({ kind: 'owner', channel: 'dm', replyTo: OWNER });
  });

  it('DM do dono via @lid + remoteJidAlt (sem 9º dígito) é comando', () => {
    const r = classifyIncoming(
      { remoteJid: '11111@lid', remoteJidAlt: '554191352141@s.whatsapp.net', fromMe: false },
      cfg,
    );
    expect(r).toMatchObject({ kind: 'owner', channel: 'dm' });
  });

  it('DM do dono via @lid resolvido pelo mapa LID→PN é comando', () => {
    const r = classifyIncoming({ remoteJid: '11111@lid', fromMe: false }, cfg, `${OWNER}@s.whatsapp.net`);
    expect(r).toMatchObject({ kind: 'owner', channel: 'dm' });
  });

  it('DM do dono via OWNER_LID configurado é comando', () => {
    const r = classifyIncoming({ remoteJid: '11111@lid', fromMe: false }, { ...cfg, ownerLid: '11111@lid' });
    expect(r).toMatchObject({ kind: 'owner', channel: 'dm' });
  });

  it('broadcast/status é ignorado', () => {
    expect(classifyIncoming({ remoteJid: 'status@broadcast', fromMe: false }, cfg).kind).toBe('ignore');
  });

  it('mensagem enviada pelo próprio chip para terceiro é ignorada', () => {
    const r = classifyIncoming({ remoteJid: '5511988887777@s.whatsapp.net', fromMe: true }, cfg);
    expect(r.kind).toBe('ignore');
  });
});

describe('classifyIncoming — self-chat e grupo', () => {
  it('self-chat configurado é comando', () => {
    const r = classifyIncoming({ remoteJid: cfg.selfChatJid, fromMe: true }, cfg);
    expect(r).toEqual({ kind: 'owner', channel: 'self', replyTo: OWNER });
  });

  it('self-chat endereçado por @lid com remoteJidAlt do dono é comando', () => {
    const r = classifyIncoming(
      { remoteJid: '11111@lid', remoteJidAlt: `${OWNER}@s.whatsapp.net`, fromMe: true },
      cfg,
    );
    expect(r).toEqual({ kind: 'owner', channel: 'self', replyTo: OWNER });
  });

  it('mensagem do próprio chip para um contato via @lid continua ignorada', () => {
    const r = classifyIncoming(
      { remoteJid: '22222@lid', remoteJidAlt: '5511988887777@s.whatsapp.net', fromMe: true },
      cfg,
    );
    expect(r.kind).toBe('ignore');
  });

  it('grupo de comandos com autor dono é comando e responde no grupo', () => {
    const r = classifyIncoming(
      { remoteJid: cfg.commandGroupJid, participant: `${OWNER}@s.whatsapp.net`, fromMe: false },
      cfg,
    );
    expect(r).toEqual({ kind: 'owner', channel: 'group', replyTo: cfg.commandGroupJid });
  });

  it('grupo de comandos com autor @lid resolvido por participantAlt é comando', () => {
    const r = classifyIncoming(
      { remoteJid: cfg.commandGroupJid, participant: '11111@lid', participantAlt: `${OWNER}@s.whatsapp.net` },
      cfg,
    );
    expect(r.kind).toBe('owner');
  });

  it('outro membro do grupo de comandos NÃO comanda', () => {
    const r = classifyIncoming(
      { remoteJid: cfg.commandGroupJid, participant: '5511988887777@s.whatsapp.net', fromMe: false },
      cfg,
    );
    expect(r.kind).toBe('ignore');
  });

  it('outros grupos são ignorados', () => {
    const r = classifyIncoming(
      { remoteJid: '999@g.us', participant: `${OWNER}@s.whatsapp.net`, fromMe: false },
      cfg,
    );
    expect(r.kind).toBe('ignore');
  });
});
