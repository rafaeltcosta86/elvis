import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { isOwnerSender, samePhone } from '../ownerGuard';

describe('samePhone', () => {
  it('compara ignorando formatação e sufixo de JID', () => {
    expect(samePhone('5541991352141@s.whatsapp.net', '+55 41 99135-2141')).toBe(true);
  });
  it('tolera o 9º dígito brasileiro', () => {
    expect(samePhone('554191352141', '5541991352141')).toBe(true);
  });
  it('rejeita números diferentes, prefixos e vazios', () => {
    expect(samePhone('55419913521419', '5541991352141')).toBe(false);
    expect(samePhone('5511988887777', '5541991352141')).toBe(false);
    expect(samePhone('', '5541991352141')).toBe(false);
  });
});

describe('isOwnerSender', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.OWNER_PHONE = '5541991352141';
    process.env.COMMAND_GROUP_JID = '120363000000000000@g.us';
    delete process.env.SELF_CHAT_JID;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('aceita o número do dono', () => {
    expect(isOwnerSender('5541991352141')).toBe(true);
  });
  it('aceita o grupo de comandos configurado', () => {
    expect(isOwnerSender('120363000000000000@g.us')).toBe(true);
  });
  it('rejeita outro número', () => {
    expect(isOwnerSender('5511988887777')).toBe(false);
  });
  it('rejeita outro grupo', () => {
    expect(isOwnerSender('999@g.us')).toBe(false);
  });
  it('rejeita tudo quando OWNER_PHONE não está definido', () => {
    delete process.env.OWNER_PHONE;
    expect(isOwnerSender('5541991352141')).toBe(false);
  });
  it('rejeita sender vazio', () => {
    expect(isOwnerSender('')).toBe(false);
  });
});
