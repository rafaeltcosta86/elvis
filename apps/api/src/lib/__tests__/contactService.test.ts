import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../prisma', () => ({
  default: {
    contact: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

import prisma from '../prisma';
import {
  findByAlias,
  findByName,
  addAlias,
  createContact,
  setOwnerAlias,
  listContacts,
  updateContact,
  deleteContact,
  findByPhone,
} from '../contactService';

const linic = {
  id: 'c1',
  name: 'Linic',
  phone: '5511988880000',
  aliases: ['/linic', 'linic'],
  owner_alias: 'Rafael',
  created_at: new Date(),
};

beforeEach(() => vi.clearAllMocks());

describe('findByAlias', () => {
  it('returns contact when alias exists', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(linic);
    const result = await findByAlias('/linic');
    expect(result).toEqual(linic);
    expect(prisma.contact.findFirst).toHaveBeenCalledWith({
      where: { aliases: { has: '/linic' } },
    });
  });

  it('returns null when alias does not exist', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(null);
    const result = await findByAlias('/unknown');
    expect(result).toBeNull();
  });
});

describe('findByName', () => {
  it('returns contact by name (case-insensitive)', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(linic);
    const result = await findByName('linic');
    expect(result).toEqual(linic);
    expect(prisma.contact.findFirst).toHaveBeenCalledWith({
      where: { name: { equals: 'linic', mode: 'insensitive' } },
    });
  });

  it('returns null when name not found', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(null);
    expect(await findByName('desconhecido')).toBeNull();
  });
});

describe('addAlias', () => {
  it('adds new alias to existing contact', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(linic);
    const updated = { ...linic, aliases: [...linic.aliases, '/li'] };
    (prisma.contact.update as any).mockResolvedValue(updated);

    const result = await addAlias('Linic', '/li');

    expect(prisma.contact.update).toHaveBeenCalledWith({
      where: { id: linic.id },
      data: { aliases: { push: '/li' } },
    });
    expect(result).toEqual(updated);
  });

  it('throws if contact not found by name', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(null);
    await expect(addAlias('Desconhecido', '/d')).rejects.toThrow('not found');
  });
});

describe('createContact', () => {
  it('uses OWNER_NAME env var as owner_alias when not provided', async () => {
    process.env.OWNER_NAME = 'Rafael';
    (prisma.contact.create as any).mockResolvedValue(linic);
    const result = await createContact('Linic', '5511988880000', ['/linic']);
    expect(prisma.contact.create).toHaveBeenCalledWith({
      data: { name: 'Linic', phone: '5511988880000', aliases: ['/linic'], owner_alias: 'Rafael' },
    });
    expect(result).toEqual(linic);
  });

  it('uses explicit ownerAlias when provided', async () => {
    (prisma.contact.create as any).mockResolvedValue({ ...linic, owner_alias: 'Rafa' });
    const result = await createContact('Linic', '5511988880000', ['/linic'], 'Rafa');
    expect(prisma.contact.create).toHaveBeenCalledWith({
      data: { name: 'Linic', phone: '5511988880000', aliases: ['/linic'], owner_alias: 'Rafa' },
    });
    expect(result.owner_alias).toBe('Rafa');
  });
});

describe('setOwnerAlias', () => {
  it('updates owner_alias for existing contact', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(linic);
    const updated = { ...linic, owner_alias: 'pai' };
    (prisma.contact.update as any).mockResolvedValue(updated);

    const result = await setOwnerAlias('Linic', 'pai');

    expect(prisma.contact.update).toHaveBeenCalledWith({
      where: { id: linic.id },
      data: { owner_alias: 'pai' },
    });
    expect(result.owner_alias).toBe('pai');
  });

  it('throws if contact not found', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(null);
    await expect(setOwnerAlias('Desconhecido', 'pai')).rejects.toThrow('not found');
  });
});

describe('listContacts', () => {
  it('returns all contacts', async () => {
    (prisma.contact.findMany as any).mockResolvedValue([linic]);
    const result = await listContacts();
    expect(result).toEqual([linic]);
  });
});

describe('updateContact', () => {
  it('updates contact name', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(linic);
    const updated = { ...linic, name: 'Rafa Siqueira' };
    (prisma.contact.update as any).mockResolvedValue(updated);

    const result = await updateContact('Linic', 'name', 'Rafa Siqueira');

    expect(prisma.contact.update).toHaveBeenCalledWith({
      where: { id: linic.id },
      data: { name: 'Rafa Siqueira' },
    });
    expect(result.name).toBe('Rafa Siqueira');
  });

  it('updates contact phone', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(linic);
    const updated = { ...linic, phone: '5511999998888' };
    (prisma.contact.update as any).mockResolvedValue(updated);

    const result = await updateContact('Linic', 'phone', '5511999998888');

    expect(prisma.contact.update).toHaveBeenCalledWith({
      where: { id: linic.id },
      data: { phone: '5511999998888' },
    });
    expect(result.phone).toBe('5511999998888');
  });

  it('updates contact alias (replaces the first one)', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(linic);
    const updated = { ...linic, aliases: ['/li', 'linic'] };
    (prisma.contact.update as any).mockResolvedValue(updated);

    const result = await updateContact('Linic', 'alias', '/li');

    expect(prisma.contact.update).toHaveBeenCalledWith({
      where: { id: linic.id },
      data: { aliases: ['/li', 'linic'] },
    });
    expect(result.aliases[0]).toBe('/li');
  });

  it('throws if contact not found', async () => {
    (prisma.contact.findFirst as any).mockResolvedValue(null);
    await expect(updateContact('Unknown', 'name', 'New Name')).rejects.toThrow('not found');
  });
});

describe('deleteContact', () => {
  it('deletes contact by id', async () => {
    (prisma.contact.delete as any).mockResolvedValue(linic);
    const result = await deleteContact('c1');
    expect(prisma.contact.delete).toHaveBeenCalledWith({
      where: { id: 'c1' },
    });
    expect(result).toEqual(linic);
  });
});

describe('findByPhone', () => {
  it('encontra contato tolerando o 9º dígito e formatação', async () => {
    (prisma.contact.findMany as any).mockResolvedValue([linic]);
    expect(await findByPhone('+55 (11) 98888-0000')).toEqual(linic);
    expect(await findByPhone('551188880000')).toEqual(linic);
  });

  it('retorna null quando nenhum contato tem o número', async () => {
    (prisma.contact.findMany as any).mockResolvedValue([linic]);
    expect(await findByPhone('5511977776666')).toBeNull();
  });
});
