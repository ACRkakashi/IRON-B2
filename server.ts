import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

// World constants mirroring client expeditionData.ts
const EXPEDITION_W = 5120;
const EXPEDITION_H = 3840;
const FINAL_BOSS_X = 2560;
const FINAL_BOSS_Y = 560;
const FINAL_BOSS_TRIGGER_R = 460;
const BOSS_STAGE_COUNT = 5;
const OBELISK_RADIUS = 92;
const OBELISK_HOLD_SECONDS = 10;
const REVIVE_RANGE = 76;
const REVIVE_SECONDS = 2.0;
const MAX_ROOM_PLAYERS = 24;
const MAX_ROOMS = 64;
const TICK_MS = 66; // ~15 Hz authoritative tick
const MAX_MSGS_PER_SEC = 110;

const ALLY_COLORS = [
  '#63e2ff',
  '#ff85c0',
  '#7be0b4',
  '#ffd84d',
  '#c99eff',
  '#ff9b38',
  '#9beeff',
  '#a6f2ce',
];

const VALID_FIGHTERS = new Set(['melee', 'ranged', 'mage']);
const VALID_SECRETS = new Set(['catacombs', 'sunken_vault', 'obsidian_depths']);
const VALID_PINGS = new Set(['danger', 'omw', 'help', 'attack']);

const QUEST_OBELISKS = [
  { id: 'obelisk_forest', name: 'BRIARWOOD OBELISK', x: 850, y: 1920, tier: 2 },
  { id: 'obelisk_graveyard', name: 'GRAVEYARD OBELISK', x: 4280, y: 3150, tier: 3 },
  { id: 'obelisk_frost', name: 'FROSTBOUND OBELISK', x: 850, y: 680, tier: 4 },
];

const GOOFY_BASE_NAMES = [
  'VIEGO', 'OUNAJI', 'FALOUJA', 'SPEEDY', 'TPSY', 'AMINE',
  'SAID', 'CRAZYMAN', 'CASANOVA', 'FLOUKI', 'LINNI',
];
const GOOFY_PREFIXES = [
  'GOOFY', 'BRAINDEAD', 'CLUMSY', 'SOGGY', 'WOBBLY', 'SLEEPY', 'CRANKY',
  'CONFUSED', 'CHUNKY', 'SWEATY', 'DERPY', 'GREASY', 'ZESTY', 'BROKE',
  'SHY', 'TINY', 'SUS', 'SALTY', 'LAZY', 'DIZZY',
];
const BADASS_PREFIXES = [
  'MIGHTY', 'BEEFY', 'WARLORD', 'TYRANT', 'EMPEROR',
  'SAVAGE', 'IRON', 'SUPREME', 'DREAD', 'OMEGA',
];

function rollGoofyName(): string {
  const pre = GOOFY_PREFIXES[Math.floor(Math.random() * GOOFY_PREFIXES.length)];
  const base = GOOFY_BASE_NAMES[Math.floor(Math.random() * GOOFY_BASE_NAMES.length)];
  return `${pre} ${base}`;
}

function rollBadassBossName(): string {
  const pre = BADASS_PREFIXES[Math.floor(Math.random() * BADASS_PREFIXES.length)];
  const base = GOOFY_BASE_NAMES[Math.floor(Math.random() * GOOFY_BASE_NAMES.length)];
  return `${pre} ${base}`;
}

interface CampaignBossCfg {
  stage: number;
  name: string;
  baseHp: number;
  hpPerExtraPlayer: number;
  killGoal: number;
  semiBossGoal: number;
  secretGoal: number;
}

const CAMPAIGN_BOSSES: CampaignBossCfg[] = [
  { stage: 1, name: 'MIGHTY VIEGO', baseHp: 14000, hpPerExtraPlayer: 4500, killGoal: 1000, semiBossGoal: 2, secretGoal: 1 },
  { stage: 2, name: 'BEEFY OUNAJI', baseHp: 32000, hpPerExtraPlayer: 9000, killGoal: 1650, semiBossGoal: 4, secretGoal: 2 },
  { stage: 3, name: 'WARLORD FALOUJA', baseHp: 64000, hpPerExtraPlayer: 16000, killGoal: 2400, semiBossGoal: 6, secretGoal: 3 },
  { stage: 4, name: 'TYRANT CRAZYMAN', baseHp: 120000, hpPerExtraPlayer: 28000, killGoal: 3300, semiBossGoal: 8, secretGoal: 3 },
  { stage: 5, name: 'EMPEROR CASANOVA', baseHp: 265000, hpPerExtraPlayer: 60000, killGoal: 4400, semiBossGoal: 11, secretGoal: 3 },
];

function getCampaignBoss(stage: number): CampaignBossCfg {
  const idx = Math.max(0, Math.min(CAMPAIGN_BOSSES.length - 1, stage - 1));
  return CAMPAIGN_BOSSES[idx];
}

interface ZoneDef {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  tier: number;
  enemies: { kind: string; weight: number; label: string; tint?: number }[];
  semiBossName: string;
  semiBossKind: string;
  semiBossTint: number;
}

const ZONES: ZoneDef[] = [
  {
    id: 'frostbound_pass',
    x: 0,
    y: 0,
    w: 1706,
    h: 1280,
    tier: 2,
    enemies: [
      { kind: 'wolf', weight: 40, label: 'FROST WOLF', tint: 0xb8f0ff },
      { kind: 'archer', weight: 28, label: 'ICE ARCHER', tint: 0x9beeff },
      { kind: 'wraith', weight: 20, label: 'CRYO WRAITH', tint: 0x63e2ff },
      { kind: 'golem', weight: 12, label: 'ICE GOLEM', tint: 0x8ad8f5 },
    ],
    semiBossName: 'FROST ALPHA',
    semiBossKind: 'wolf',
    semiBossTint: 0x63e2ff,
  },
  {
    id: 'imperial_citadel',
    x: 1706,
    y: 0,
    w: 1707,
    h: 1280,
    tier: 5,
    enemies: [
      { kind: 'brute', weight: 38, label: 'GUARD' },
      { kind: 'wraith', weight: 24, label: 'SHOGUN MAGE' },
      { kind: 'archer', weight: 24, label: 'IMPERIAL BOW' },
      { kind: 'golem', weight: 14, label: 'BASTION' },
    ],
    semiBossName: 'ROYAL GUARD',
    semiBossKind: 'brute',
    semiBossTint: 0xf5c84c,
  },
  {
    id: 'molten_crypt',
    x: 3413,
    y: 0,
    w: 1707,
    h: 1280,
    tier: 4,
    enemies: [
      { kind: 'minion', weight: 38, label: 'EMBER IMP', tint: 0xff8c52 },
      { kind: 'brute', weight: 26, label: 'ASH BRUTE', tint: 0xff6438 },
      { kind: 'wraith', weight: 20, label: 'ASH WRAITH', tint: 0xff5252 },
      { kind: 'golem', weight: 16, label: 'MAGMA GOLEM', tint: 0xff7a4d },
    ],
    semiBossName: 'PYRE LORD',
    semiBossKind: 'golem',
    semiBossTint: 0xff6438,
  },
  {
    id: 'briarwood_forest',
    x: 0,
    y: 1280,
    w: 1706,
    h: 1280,
    tier: 1,
    enemies: [
      { kind: 'wolf', weight: 36, label: 'WOOD WOLF' },
      { kind: 'raider', weight: 34, label: 'BANDIT' },
      { kind: 'slime', weight: 20, label: 'MOSS SLIME', tint: 0x8ca653 },
      { kind: 'archer', weight: 10, label: 'POACHER' },
    ],
    semiBossName: 'BRIAR STALKER',
    semiBossKind: 'wolf',
    semiBossTint: 0x8ca653,
  },
  {
    id: 'amber_canyon',
    x: 1706,
    y: 1280,
    w: 1707,
    h: 1280,
    tier: 2,
    enemies: [
      { kind: 'raider', weight: 32, label: 'SAND RAIDER' },
      { kind: 'wolf', weight: 28, label: 'CANYON HOUND', tint: 0xf2b36d },
      { kind: 'archer', weight: 24, label: 'SUN ARCHER', tint: 0xffd07a },
      { kind: 'golem', weight: 16, label: 'MESA GOLEM', tint: 0xe6a165 },
    ],
    semiBossName: 'CANYON WARLORD',
    semiBossKind: 'golem',
    semiBossTint: 0xf29224,
  },
  {
    id: 'mossy_ruins',
    x: 3413,
    y: 1280,
    w: 1707,
    h: 1280,
    tier: 3,
    enemies: [
      { kind: 'golem', weight: 36, label: 'RUIN GOLEM' },
      { kind: 'slime', weight: 22, label: 'RELIC SLIME', tint: 0x7be0b4 },
      { kind: 'archer', weight: 22, label: 'RUIN ARCHER', tint: 0xa6f2ce },
      { kind: 'zombie', weight: 20, label: 'MOSS GHOUL', tint: 0x99cc88 },
    ],
    semiBossName: 'COLOSSUS OF MOSS',
    semiBossKind: 'golem',
    semiBossTint: 0x8ca653,
  },
  {
    id: 'crossroads_camp',
    x: 0,
    y: 2560,
    w: 1706,
    h: 1280,
    tier: 0,
    enemies: [
      { kind: 'raider', weight: 65, label: 'SCOUT' },
      { kind: 'wolf', weight: 20, label: 'STRAY WOLF' },
      { kind: 'archer', weight: 15, label: 'OUTLAW' },
    ],
    semiBossName: 'SCOUT CAPTAIN',
    semiBossKind: 'raider',
    semiBossTint: 0xf5c84c,
  },
  {
    id: 'sunken_lake',
    x: 1706,
    y: 2560,
    w: 1707,
    h: 1280,
    tier: 1,
    enemies: [
      { kind: 'slime', weight: 48, label: 'MIRE SLIME' },
      { kind: 'archer', weight: 26, label: 'TIDE CASTER', tint: 0x63e2ff },
      { kind: 'zombie', weight: 16, label: 'DROWNED', tint: 0x89c4cc },
      { kind: 'wolf', weight: 10, label: 'FEN HOUND' },
    ],
    semiBossName: 'LAKE LEVIATHAN',
    semiBossKind: 'slime',
    semiBossTint: 0x63e2ff,
  },
  {
    id: 'ashen_graveyard',
    x: 3413,
    y: 2560,
    w: 1707,
    h: 1280,
    tier: 2,
    enemies: [
      { kind: 'skeleton', weight: 42, label: 'SKELETON' },
      { kind: 'archer', weight: 28, label: 'BONE ARCHER' },
      { kind: 'skel_wraith', weight: 16, label: 'LICH SKELETON', tint: 0xd9c2ff },
      { kind: 'skel_knight', weight: 14, label: 'BONE GUARD' },
    ],
    semiBossName: 'SKELETON KING VEX',
    semiBossKind: 'skel_knight',
    semiBossTint: 0xfff09c,
  },
];

interface SecretDef {
  id: string;
  w: number;
  h: number;
  tier: number;
  enemies: { kind: string; weight: number; label: string; tint?: number }[];
  semiBossName: string;
  semiBossKind: string;
  semiBossTint: number;
}

const SECRETS: Record<string, SecretDef> = {
  catacombs: {
    id: 'catacombs',
    w: 1120,
    h: 840,
    tier: 4,
    enemies: [
      { kind: 'skel_knight', weight: 32, label: 'CRYPT KNIGHT', tint: 0xe6d6ff },
      { kind: 'skel_wraith', weight: 28, label: 'PLAGUE LICH', tint: 0xc99eff },
      { kind: 'zombie', weight: 22, label: 'TOMB GHOUL', tint: 0xb0a3c4 },
      { kind: 'skeleton', weight: 18, label: 'BONE STALKER', tint: 0xfff0d9 },
    ],
    semiBossName: 'LICH LORD MALAK',
    semiBossKind: 'skel_wraith',
    semiBossTint: 0xd9a8ff,
  },
  sunken_vault: {
    id: 'sunken_vault',
    w: 1120,
    h: 840,
    tier: 4,
    enemies: [
      { kind: 'golem', weight: 28, label: 'CORAL GOLEM', tint: 0x7be0b4 },
      { kind: 'wraith', weight: 28, label: 'ABYSS CASTER', tint: 0x63e2ff },
      { kind: 'slime', weight: 26, label: 'DEEP OOZE', tint: 0x4cc4e6 },
      { kind: 'archer', weight: 18, label: 'TIDE HUNTER', tint: 0x9beeff },
    ],
    semiBossName: 'ABYSSAL ORACLE',
    semiBossKind: 'wraith',
    semiBossTint: 0x63e2ff,
  },
  obsidian_depths: {
    id: 'obsidian_depths',
    w: 1120,
    h: 840,
    tier: 5,
    enemies: [
      { kind: 'brute', weight: 30, label: 'HELLFIRE WARDEN', tint: 0xff7a4d },
      { kind: 'golem', weight: 26, label: 'MAGMA GOLEM', tint: 0xff8c52 },
      { kind: 'minion', weight: 26, label: 'EMBER IMP', tint: 0xffb366 },
      { kind: 'wraith', weight: 18, label: 'CINDER WRAITH', tint: 0xff5252 },
    ],
    semiBossName: 'OBSIDIAN TITAN',
    semiBossKind: 'golem',
    semiBossTint: 0xff6438,
  },
};

function getZoneAt(x: number, y: number): ZoneDef {
  for (const z of ZONES) {
    if (x >= z.x && x < z.x + z.w && y >= z.y && y < z.y + z.h) return z;
  }
  return ZONES[6];
}

function rollEnemy(pool: { kind: string; weight: number; label: string; tint?: number }[]) {
  let total = 0;
  for (const p of pool) total += p.weight;
  let r = Math.random() * total;
  for (const p of pool) {
    r -= p.weight;
    if (r <= 0) return p;
  }
  return pool[0];
}

function sanitizeRoomId(raw: unknown): string {
  if (typeof raw !== 'string') return 'main';
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
  return cleaned || 'main';
}

function sanitizeName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Hero';
  const cleaned = raw
    .replace(/[<>&"'`]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 16);
  return cleaned || 'Hero';
}

function clampFinite(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function baseEnemyStats(kind: string, tier: number, isSemiBoss: boolean): { hp: number; speed: number; dmg: number } {
  const hpScale = Math.max(1.45, 1.55 + tier * 0.28 + Math.max(0, tier - 4) * 0.08);
  let hp = 28;
  let speed = 50;
  let dmg = 10;
  switch (kind) {
    case 'archer':
      hp = 22;
      speed = 46;
      dmg = 9;
      break;
    case 'minion':
      hp = 20;
      speed = 60;
      dmg = 9;
      break;
    case 'wolf':
      hp = 26;
      speed = 70;
      dmg = 9;
      break;
    case 'slime':
      hp = 38;
      speed = 40;
      dmg = 8;
      break;
    case 'zombie':
      hp = 48;
      speed = 36;
      dmg = 11;
      break;
    case 'golem':
      hp = 92;
      speed = 28;
      dmg = 15;
      break;
    case 'wraith':
    case 'skel_wraith':
      hp = 34;
      speed = 42;
      dmg = 11;
      break;
    case 'skeleton':
      hp = 38;
      speed = 48;
      dmg = 10;
      break;
    case 'skel_knight':
      hp = 74;
      speed = 33;
      dmg = 14;
      break;
    case 'brute':
      hp = 68;
      speed = 32;
      dmg = 14;
      break;
    default:
      hp = 28;
      speed = 50;
      dmg = 10;
  }
  let maxHp = Math.round(hp * hpScale);
  if (isSemiBoss) {
    maxHp = Math.round(Math.max(2400, maxHp * 36));
    speed = Math.max(30, speed * 0.72);
  }
  return { hp: maxHp, speed, dmg: Math.max(4, Math.round(dmg * (1 + tier * 0.06))) };
}

interface ServerPlayer {
  id: string;
  ws: WebSocket;
  name: string;
  color: string;
  fighterId: string;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  shield: number;
  maxShield: number;
  facingX: number;
  aimAngle: number;
  animState: string;
  meleePose: string | null;
  beamActive: boolean;
  beamLen: number;
  secretAreaId: string | null;
  alive: boolean;
  downed: boolean;
  reviveProgress: number;
  kills: number;
  level: number;
  dashActive: boolean;
  msgCount: number;
  msgResetAt: number;
  lastPingAt: number;
}

interface ServerEnemy {
  id: string;
  kind: string;
  label: string;
  tint: number | null;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  speed: number;
  dmg: number;
  tier: number;
  isSemiBoss: boolean;
  secretAreaId: string | null;
  kbVx: number;
  kbVy: number;
  facingX: number;
  // Semi-boss per-attacker + per-weapon repeat hit resistance window (server-authoritative)
  hitWindows: Map<string, number>;
}

interface ServerBoss {
  active: boolean;
  defeated: boolean;
  stage: number;
  name: string;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  summonReason: 'none' | 'kills' | 'quests' | 'sanctum';
}

interface ServerObelisk {
  id: string;
  name: string;
  x: number;
  y: number;
  tier: number;
  progress: number;
  completed: boolean;
  charging: boolean;
  waveTimer: number;
}

interface RoomState {
  id: string;
  players: Map<string, ServerPlayer>;
  enemies: Map<string, ServerEnemy>;
  boss: ServerBoss;
  bossStage: number;
  bossDefeatedCount: number;
  obelisks: ServerObelisk[];
  nextEnemySeq: number;
  spawnTimer: number;
  semiBossTimer: number;
  secretSpawnTimers: Record<string, number>;
  secretBossDefeated: Set<string>;
  semiBossesKilled: number;
  totalKills: number;
  clock: number;
  runClock: number;
  colorSeq: number;
  pingSeq: number;
  interval: NodeJS.Timeout;
}

const rooms = new Map<string, RoomState>();

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room: RoomState, payload: unknown, excludeId?: string): void {
  const data = JSON.stringify(payload);
  for (const p of room.players.values()) {
    if (p.id === excludeId) continue;
    if (p.ws.readyState === WebSocket.OPEN) {
      p.ws.send(data);
    }
  }
}

function serializePlayer(p: ServerPlayer) {
  return {
    id: p.id,
    name: p.name,
    color: p.color,
    fighterId: p.fighterId,
    x: Math.round(p.x * 10) / 10,
    y: Math.round(p.y * 10) / 10,
    hp: Math.round(p.hp),
    maxHp: Math.round(p.maxHp),
    shield: Math.round(p.shield),
    maxShield: Math.round(p.maxShield),
    facingX: p.facingX,
    aimAngle: Math.round(p.aimAngle * 100) / 100,
    animState: p.animState,
    meleePose: p.meleePose,
    beamActive: p.beamActive,
    beamLen: Math.round(p.beamLen),
    secretAreaId: p.secretAreaId,
    alive: p.alive,
    downed: p.downed,
    reviveProgress: Math.round(p.reviveProgress * 100) / 100,
    kills: p.kills,
    level: p.level,
    dashActive: p.dashActive,
  };
}

function getTimeScaling(runClock: number): { hpMult: number; dmgMult: number; threatLevel: number } {
  const mins = Math.max(0, runClock / 60);
  return {
    hpMult: Math.round((1 + mins * 0.22) * 100) / 100,
    dmgMult: Math.round((1 + mins * 0.14) * 100) / 100,
    threatLevel: 1 + Math.floor(mins),
  };
}

function serializeObelisks(room: RoomState) {
  return room.obelisks.map((o) => ({
    id: o.id,
    progress: Math.round(o.progress * 100) / 100,
    completed: o.completed,
    charging: o.charging,
  }));
}

function areAllQuestsComplete(room: RoomState): boolean {
  const cfg = getCampaignBoss(room.bossStage);
  const allObelisks = room.obelisks.every((o) => o.completed);
  const allSecrets = room.secretBossDefeated.size >= cfg.secretGoal;
  const allSemi = room.semiBossesKilled >= cfg.semiBossGoal;
  return allObelisks && allSecrets && allSemi;
}

function awakenBoss(room: RoomState, reason: 'kills' | 'quests' | 'sanctum'): void {
  if (room.boss.active || room.boss.defeated) return;
  const cfg = getCampaignBoss(room.bossStage);
  const scaling = getTimeScaling(room.runClock);
  const playerBonus = Math.max(0, room.players.size - 1) * cfg.hpPerExtraPlayer;
  const maxHp = Math.round((cfg.baseHp + playerBonus) * (1 + Math.max(0, scaling.threatLevel - 1) * 0.08));
  room.boss.active = true;
  room.boss.stage = cfg.stage;
  room.boss.name = cfg.name;
  room.boss.summonReason = reason;
  room.boss.hp = maxHp;
  room.boss.maxHp = maxHp;
  room.boss.x = FINAL_BOSS_X;
  room.boss.y = FINAL_BOSS_Y;
  broadcastRoom(room, { type: 'boss_awaken', boss: room.boss, reason });
}

function serializeEnemy(e: ServerEnemy) {
  return {
    id: e.id,
    kind: e.kind,
    label: e.label,
    tint: e.tint,
    x: Math.round(e.x),
    y: Math.round(e.y),
    hp: Math.round(e.hp),
    maxHp: Math.round(e.maxHp),
    tier: e.tier,
    isSemiBoss: e.isSemiBoss,
    secretAreaId: e.secretAreaId,
    facingX: e.facingX,
  };
}

function spawnEnemyInRoom(
  room: RoomState,
  opts: {
    kind: string;
    label: string;
    tint?: number;
    x: number;
    y: number;
    tier: number;
    isSemiBoss: boolean;
    secretAreaId: string | null;
  },
): ServerEnemy {
  const id = `e${++room.nextEnemySeq}`;
  const base = baseEnemyStats(opts.kind, opts.tier, opts.isSemiBoss);
  const scale = getTimeScaling(room.runClock);
  const hp = Math.round(base.hp * scale.hpMult);
  const dmg = Math.max(4, Math.round(base.dmg * scale.dmgMult));
  const enemy: ServerEnemy = {
    id,
    kind: opts.kind,
    label: opts.label,
    tint: typeof opts.tint === 'number' ? opts.tint : null,
    x: opts.x,
    y: opts.y,
    hp,
    maxHp: hp,
    speed: base.speed,
    dmg,
    tier: opts.tier,
    isSemiBoss: opts.isSemiBoss,
    secretAreaId: opts.secretAreaId,
    kbVx: 0,
    kbVy: 0,
    facingX: 1,
    hitWindows: new Map(),
  };
  room.enemies.set(id, enemy);
  return enemy;
}

function spawnSecretGuardian(room: RoomState, secretId: string): void {
  if (room.secretBossDefeated.has(secretId)) return;
  const def = SECRETS[secretId];
  if (!def) return;
  for (const e of room.enemies.values()) {
    if (e.secretAreaId === secretId && e.isSemiBoss) return;
  }
  const boss = spawnEnemyInRoom(room, {
    kind: def.semiBossKind,
    label: def.semiBossName,
    tint: def.semiBossTint,
    x: def.w / 2,
    y: def.h / 2 - 40,
    tier: Math.max(4, def.tier * 2 + 2),
    isSemiBoss: true,
    secretAreaId: secretId,
  });
  broadcastRoom(room, { type: 'enemy_spawn', enemy: serializeEnemy(boss), banner: `${def.semiBossName}` });
}

function tickRoom(room: RoomState): void {
  const dt = TICK_MS / 1000;
  room.clock += dt;

  const surfacePlayers: ServerPlayer[] = [];
  const secretPlayers = new Map<string, ServerPlayer[]>();

  for (const p of room.players.values()) {
    if (!p.alive) continue;
    if (p.secretAreaId && SECRETS[p.secretAreaId]) {
      const list = secretPlayers.get(p.secretAreaId) ?? [];
      list.push(p);
      secretPlayers.set(p.secretAreaId, list);
    } else {
      surfacePlayers.push(p);
    }
  }

  // Advance run difficulty timer whenever any player is active
  if (surfacePlayers.length > 0 || secretPlayers.size > 0) {
    room.runClock += dt;
  }

  // Trigger shared Campaign Boss via stage killGoal OR all 3 quests completed OR (Stage 1 only) entering North Citadel
  const stageCfg = getCampaignBoss(room.bossStage);
  if (!room.boss.active && !room.boss.defeated) {
    if (room.totalKills >= stageCfg.killGoal) {
      awakenBoss(room, 'kills');
    } else if (areAllQuestsComplete(room)) {
      awakenBoss(room, 'quests');
    } else if (room.bossStage === 1) {
      for (const p of surfacePlayers) {
        if (Math.hypot(p.x - FINAL_BOSS_X, p.y - FINAL_BOSS_Y) < FINAL_BOSS_TRIGGER_R) {
          awakenBoss(room, 'sanctum');
          break;
        }
      }
    }
  }

  // Update 3 Quest Obelisks (hold the glowing ring for 10s while fighting ambush waves!)
  for (const ob of room.obelisks) {
    if (ob.completed) {
      ob.charging = false;
      continue;
    }
    const inside = surfacePlayers.some((p) => Math.hypot(p.x - ob.x, p.y - ob.y) <= OBELISK_RADIUS);
    ob.charging = inside;
    if (inside) {
      ob.progress = Math.min(1, ob.progress + dt / OBELISK_HOLD_SECONDS);
      ob.waveTimer -= dt;
      if (ob.waveTimer <= 0) {
        ob.waveTimer = 2.6;
        const zone = getZoneAt(ob.x, ob.y);
        for (let k = 0; k < 3; k++) {
          const pick = rollEnemy(zone.enemies);
          const ang = Math.random() * Math.PI * 2;
          const dist = 135 + Math.random() * 55;
          spawnEnemyInRoom(room, {
            kind: pick.kind,
            label: rollGoofyName(),
            tint: pick.tint,
            x: Math.max(60, Math.min(EXPEDITION_W - 60, ob.x + Math.cos(ang) * dist)),
            y: Math.max(70, Math.min(EXPEDITION_H - 60, ob.y + Math.sin(ang) * dist)),
            tier: ob.tier * 2 + 2,
            isSemiBoss: false,
            secretAreaId: null,
          });
        }
      }
      if (ob.progress >= 1) {
        ob.completed = true;
        ob.charging = false;
        const completedCount = room.obelisks.filter((o) => o.completed).length;
        broadcastRoom(room, {
          type: 'obelisk_complete',
          id: ob.id,
          name: ob.name,
          x: ob.x,
          y: ob.y,
          completedCount,
        });
        if (!room.boss.active && !room.boss.defeated && areAllQuestsComplete(room)) {
          awakenBoss(room, 'quests');
        }
      }
    } else if (ob.progress > 0) {
      ob.progress = Math.max(0, ob.progress - dt * 0.045);
    }
  }

  // Unlimited surface enemy spawning around active surface players
  if (surfacePlayers.length > 0 && !room.boss.defeated) {
    const surfaceEnemiesCount = (() => {
      let c = 0;
      for (const e of room.enemies.values()) {
        if (!e.secretAreaId) c++;
      }
      return c;
    })();
    const surfaceCap = Math.min(68, 28 + surfacePlayers.length * 10);
    room.spawnTimer -= dt;
    if (room.spawnTimer <= 0 && surfaceEnemiesCount < surfaceCap) {
      room.spawnTimer = room.boss.active ? 1.4 : 0.72;
      const anchor = surfacePlayers[Math.floor(Math.random() * surfacePlayers.length)];
      const zone = getZoneAt(anchor.x, anchor.y);
      const pack = room.boss.active ? 2 : Math.random() < 0.45 ? 2 : 1;
      for (let i = 0; i < pack; i++) {
        const pick = room.boss.active ? { kind: 'minion', label: `VOID ${rollGoofyName()}`, tint: 0xff7a9e } : rollEnemy(zone.enemies);
        const ang = Math.random() * Math.PI * 2;
        const dist = room.boss.active ? 90 + Math.random() * 80 : 210 + Math.random() * 90;
        const cx = room.boss.active ? room.boss.x : anchor.x;
        const cy = room.boss.active ? room.boss.y : anchor.y;
        const ex = Math.max(60, Math.min(EXPEDITION_W - 60, cx + Math.cos(ang) * dist));
        const ey = Math.max(70, Math.min(EXPEDITION_H - 60, cy + Math.sin(ang) * dist));
        spawnEnemyInRoom(room, {
          kind: pick.kind,
          label: room.boss.active ? pick.label : rollGoofyName(),
          tint: pick.tint,
          x: ex,
          y: ey,
          tier: Math.max(0, zone.tier * 2),
          isSemiBoss: false,
          secretAreaId: null,
        });
      }
    }

    // Shared 1-minute Semi-Boss spawn on the surface map
    if (!room.boss.active) {
      room.semiBossTimer -= dt;
      if (room.semiBossTimer <= 0) {
        room.semiBossTimer = 60;
        const anchor = surfacePlayers[Math.floor(Math.random() * surfacePlayers.length)];
        const zone = getZoneAt(anchor.x, anchor.y);
        const ang = Math.random() * Math.PI * 2;
        const ex = Math.max(80, Math.min(EXPEDITION_W - 80, anchor.x + Math.cos(ang) * 195));
        const ey = Math.max(90, Math.min(EXPEDITION_H - 80, anchor.y + Math.sin(ang) * 195));
        const sbName = rollBadassBossName();
        const sb = spawnEnemyInRoom(room, {
          kind: zone.semiBossKind,
          label: sbName,
          tint: zone.semiBossTint,
          x: ex,
          y: ey,
          tier: Math.max(2, zone.tier * 2 + 2),
          isSemiBoss: true,
          secretAreaId: null,
        });
        broadcastRoom(room, {
          type: 'enemy_spawn',
          enemy: serializeEnemy(sb),
          banner: `SEMI-BOSS: ${sbName}!`,
        });
      }
    }
  }

  // Spawn secret chamber enemies & ensure guardian semi-boss is present
  for (const [sid, list] of secretPlayers.entries()) {
    const def = SECRETS[sid];
    if (!def || list.length === 0) continue;
    spawnSecretGuardian(room, sid);
    let count = 0;
    for (const e of room.enemies.values()) {
      if (e.secretAreaId === sid) count++;
    }
    const timer = (room.secretSpawnTimers[sid] ?? 0.8) - dt;
    if (timer <= 0 && count < Math.min(24, 12 + list.length * 4)) {
      room.secretSpawnTimers[sid] = 1.15;
      const anchor = list[Math.floor(Math.random() * list.length)];
      const pick = rollEnemy(def.enemies);
      const ang = Math.random() * Math.PI * 2;
      const ex = Math.max(60, Math.min(def.w - 60, anchor.x + Math.cos(ang) * 195));
      const ey = Math.max(70, Math.min(def.h - 60, anchor.y + Math.sin(ang) * 195));
      spawnEnemyInRoom(room, {
        kind: pick.kind,
        label: rollGoofyName(),
        tint: pick.tint,
        x: ex,
        y: ey,
        tier: def.tier * 2 + 1,
        isSemiBoss: false,
        secretAreaId: sid,
      });
    } else {
      room.secretSpawnTimers[sid] = timer;
    }
  }

  // Move every enemy smoothly toward its nearest alive player in the same realm
  for (const [id, e] of room.enemies.entries()) {
    const candidates = e.secretAreaId ? (secretPlayers.get(e.secretAreaId) ?? []) : surfacePlayers;
    if (candidates.length === 0) {
      // Remove orphaned regular foes if nobody is in that realm anymore (keep semi-bosses!)
      if (!e.isSemiBoss) {
        room.enemies.delete(id);
      }
      continue;
    }

    let nearest = candidates[0];
    let bestD = Math.hypot(nearest.x - e.x, nearest.y - e.y);
    for (let i = 1; i < candidates.length; i++) {
      const d = Math.hypot(candidates[i].x - e.x, candidates[i].y - e.y);
      if (d < bestD) {
        bestD = d;
        nearest = candidates[i];
      }
    }

    // Recycle faraway non-boss surface foes so hordes stay near the squad
    if (!e.secretAreaId && !e.isSemiBoss && bestD > 820) {
      room.enemies.delete(id);
      continue;
    }

    // Apply decaying knockback
    if (Math.hypot(e.kbVx, e.kbVy) > 2) {
      e.x += e.kbVx * dt;
      e.y += e.kbVy * dt;
      const damp = Math.pow(0.04, dt);
      e.kbVx *= damp;
      e.kbVy *= damp;
    }

    const dx = nearest.x - e.x;
    const dy = nearest.y - e.y;
    if (Math.abs(dx) > 1) e.facingX = dx >= 0 ? 1 : -1;

    const isRanged = (e.kind === 'archer' || e.kind === 'wraith' || e.kind === 'skel_wraith') && !e.isSemiBoss;
    if (bestD > 1) {
      if (isRanged) {
        if (bestD > 110) {
          e.x += (dx / bestD) * e.speed * dt;
          e.y += (dy / bestD) * e.speed * dt;
        } else if (bestD < 62) {
          e.x -= (dx / bestD) * e.speed * 0.7 * dt;
          e.y -= (dy / bestD) * e.speed * 0.7 * dt;
        }
      } else if (bestD > 14) {
        e.x += (dx / bestD) * e.speed * dt;
        e.y += (dy / bestD) * e.speed * dt;
      }
    }

    // Clamp to realm bounds
    if (e.secretAreaId && SECRETS[e.secretAreaId]) {
      const def = SECRETS[e.secretAreaId];
      e.x = Math.max(36, Math.min(def.w - 36, e.x));
      e.y = Math.max(46, Math.min(def.h - 36, e.y));
    } else {
      e.x = Math.max(36, Math.min(EXPEDITION_W - 36, e.x));
      e.y = Math.max(46, Math.min(EXPEDITION_H - 36, e.y));
    }
  }

  // Broadcast compact authoritative snapshot to everyone in the room
  const playersArr: ReturnType<typeof serializePlayer>[] = [];
  for (const p of room.players.values()) {
    playersArr.push(serializePlayer(p));
  }
  const enemiesArr: ReturnType<typeof serializeEnemy>[] = [];
  for (const e of room.enemies.values()) {
    enemiesArr.push(serializeEnemy(e));
  }

  const scaling = getTimeScaling(room.runClock);
  const currentCfg = getCampaignBoss(room.bossStage);
  broadcastRoom(room, {
    type: 'snap',
    t: Math.round(room.clock * 100) / 100,
    runClock: Math.round(room.runClock),
    enemyHpMult: scaling.hpMult,
    enemyDmgMult: scaling.dmgMult,
    threatLevel: scaling.threatLevel,
    totalKills: room.totalKills,
    semiBossesKilled: room.semiBossesKilled,
    secretBossesKilled: room.secretBossDefeated.size,
    obelisks: serializeObelisks(room),
    bossSummonReason: room.boss.summonReason,
    bossStage: room.bossStage,
    bossName: currentCfg.name,
    killGoal: currentCfg.killGoal,
    bossDefeatedCount: room.bossDefeatedCount,
    semiBossTimer: Math.max(0, Math.round(room.semiBossTimer)),
    boss: room.boss,
    players: playersArr,
    enemies: enemiesArr,
  });
}

function getOrCreateRoom(roomId: string): RoomState | null {
  const existing = rooms.get(roomId);
  if (existing) return existing;
  if (rooms.size >= MAX_ROOMS) return null;

  const firstCfg = getCampaignBoss(1);
  const room: RoomState = {
    id: roomId,
    players: new Map(),
    enemies: new Map(),
    boss: {
      active: false,
      defeated: false,
      stage: firstCfg.stage,
      name: firstCfg.name,
      x: FINAL_BOSS_X,
      y: FINAL_BOSS_Y,
      hp: firstCfg.baseHp,
      maxHp: firstCfg.baseHp,
      summonReason: 'none',
    },
    bossStage: 1,
    bossDefeatedCount: 0,
    obelisks: QUEST_OBELISKS.map((def) => ({
      ...def,
      progress: 0,
      completed: false,
      charging: false,
      waveTimer: 0.4,
    })),
    nextEnemySeq: 0,
    spawnTimer: 0.6,
    semiBossTimer: 60,
    secretSpawnTimers: {},
    secretBossDefeated: new Set(),
    semiBossesKilled: 0,
    totalKills: 0,
    clock: 0,
    runClock: 0,
    colorSeq: 0,
    pingSeq: 0,
    interval: setInterval(() => tickRoom(room), TICK_MS),
  };
  rooms.set(roomId, room);
  return room;
}

function destroyRoomIfEmpty(room: RoomState): void {
  if (room.players.size === 0) {
    clearInterval(room.interval);
    rooms.delete(room.id);
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      rooms: rooms.size,
      players: Array.from(rooms.values()).reduce((acc, r) => acc + r.players.size, 0),
    });
  });

  if (IS_PROD) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.resolve(distDir, 'index.html');
      if (indexFile.startsWith(distDir + path.sep) && fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Not found');
      }
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 16 * 1024,
  });

  wss.on('connection', (ws, req) => {
    const reqUrl = new URL(req.url || '/ws', 'http://localhost');
    const roomId = sanitizeRoomId(reqUrl.searchParams.get('room'));
    const name = sanitizeName(reqUrl.searchParams.get('name'));
    const rawFighter = reqUrl.searchParams.get('fighter') || 'ranged';
    const fighterId = VALID_FIGHTERS.has(rawFighter) ? rawFighter : 'ranged';

    const room = getOrCreateRoom(roomId);
    if (!room || room.players.size >= MAX_ROOM_PLAYERS) {
      sendJson(ws, { type: 'error', message: 'Room is full' });
      ws.close(1013, 'Room is full');
      return;
    }

    const playerId = crypto.randomBytes(6).toString('hex');
    const color = ALLY_COLORS[room.colorSeq++ % ALLY_COLORS.length];

    const player: ServerPlayer = {
      id: playerId,
      ws,
      name,
      color,
      fighterId,
      x: 850,
      y: 3260,
      hp: 80,
      maxHp: 80,
      shield: 0,
      maxShield: 0,
      facingX: 1,
      aimAngle: 0,
      animState: 'idle',
      meleePose: null,
      beamActive: false,
      beamLen: 0,
      secretAreaId: null,
      alive: true,
      downed: false,
      reviveProgress: 0,
      kills: 0,
      level: 1,
      dashActive: false,
      msgCount: 0,
      msgResetAt: Date.now() + 1000,
      lastPingAt: 0,
    };

    room.players.set(playerId, player);

    // Send full initial state to joining player
    const scaling = getTimeScaling(room.runClock);
    const currentCfg = getCampaignBoss(room.bossStage);
    sendJson(ws, {
      type: 'init',
      selfId: playerId,
      roomId,
      color,
      runClock: Math.round(room.runClock),
      enemyHpMult: scaling.hpMult,
      enemyDmgMult: scaling.dmgMult,
      threatLevel: scaling.threatLevel,
      totalKills: room.totalKills,
      semiBossesKilled: room.semiBossesKilled,
      secretBossesKilled: room.secretBossDefeated.size,
      obelisks: serializeObelisks(room),
      bossSummonReason: room.boss.summonReason,
      bossStage: room.bossStage,
      bossName: currentCfg.name,
      killGoal: currentCfg.killGoal,
      bossDefeatedCount: room.bossDefeatedCount,
      semiBossTimer: Math.max(0, Math.round(room.semiBossTimer)),
      boss: room.boss,
      players: Array.from(room.players.values()).map(serializePlayer),
      enemies: Array.from(room.enemies.values()).map(serializeEnemy),
    });

    // Notify everyone else in the room immediately
    broadcastRoom(
      room,
      { type: 'player_join', player: serializePlayer(player) },
      playerId,
    );

    ws.on('message', (raw) => {
      const now = Date.now();
      if (now > player.msgResetAt) {
        player.msgCount = 0;
        player.msgResetAt = now + 1000;
      }
      if (++player.msgCount > MAX_MSGS_PER_SEC) {
        ws.close(1008, 'Rate limit exceeded');
        return;
      }

      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(String(raw));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const type = msg.type;

      if (type === 'state') {
        const sec =
          typeof msg.secretAreaId === 'string' && VALID_SECRETS.has(msg.secretAreaId)
            ? msg.secretAreaId
            : null;
        const maxW = sec ? SECRETS[sec].w : EXPEDITION_W;
        const maxH = sec ? SECRETS[sec].h : EXPEDITION_H;
        player.secretAreaId = sec;
        player.x = clampFinite(msg.x, 0, maxW, player.x);
        player.y = clampFinite(msg.y, 0, maxH, player.y);
        player.maxHp = clampFinite(msg.maxHp, 1, 5000, player.maxHp);
        player.hp = clampFinite(msg.hp, 0, player.maxHp, player.hp);
        player.maxShield = clampFinite(msg.maxShield, 0, 5000, player.maxShield);
        player.shield = clampFinite(msg.shield, 0, player.maxShield, player.shield);
        player.facingX = msg.facingX === -1 ? -1 : 1;
        player.aimAngle = clampFinite(msg.aimAngle, -Math.PI * 2, Math.PI * 2, player.aimAngle);
        if (typeof msg.fighterId === 'string' && VALID_FIGHTERS.has(msg.fighterId)) {
          player.fighterId = msg.fighterId;
        }
        if (typeof msg.name === 'string') {
          player.name = sanitizeName(msg.name);
        }
        if (typeof msg.animState === 'string' && msg.animState.length <= 16) {
          player.animState = msg.animState;
        }
        player.meleePose =
          typeof msg.meleePose === 'string' && msg.meleePose.length <= 24 ? msg.meleePose : null;
        player.beamActive = Boolean(msg.beamActive);
        player.beamLen = clampFinite(msg.beamLen, 0, 420, 0);
        player.alive = Boolean(msg.alive);
        const wantsDowned = Boolean(msg.downed);
        if (wantsDowned && !player.downed) {
          player.downed = true;
          player.alive = false;
          player.reviveProgress = 0;
        } else if (!wantsDowned && player.alive) {
          player.downed = false;
          player.reviveProgress = 0;
        }
        player.kills = Math.floor(clampFinite(msg.kills, 0, 1000000, player.kills));
        player.level = Math.floor(clampFinite(msg.level, 1, 999, player.level));
        player.dashActive = Boolean(msg.dashActive);
      } else if (type === 'dmg_enemy') {
        const enemyId = typeof msg.enemyId === 'string' ? msg.enemyId : '';
        const enemy = room.enemies.get(enemyId);
        if (!enemy || !player.alive) return;
        if (enemy.secretAreaId !== player.secretAreaId) return;

        let dmg = clampFinite(msg.damage, 1, 450, 0);
        if (dmg <= 0) return;

        const src =
          typeof msg.sourceWeapon === 'string' && msg.sourceWeapon.length <= 32
            ? msg.sourceWeapon
            : 'basic';
        let reduced = false;
        // Authoritative Semi-Boss rule: 1st hit from a weapon/ability = 100%, repeat within 1.15s = 50%
        if (enemy.isSemiBoss) {
          const hitKey = `${player.id}:${src}`;
          const prev = enemy.hitWindows.get(hitKey);
          if (prev !== undefined && room.clock - prev < 1.15) {
            dmg *= 0.5;
            reduced = true;
          } else {
            enemy.hitWindows.set(hitKey, room.clock);
          }
        }
        const actual = Math.max(1, Math.round(dmg));
        enemy.hp = Math.max(0, enemy.hp - actual);

        const knockForce = clampFinite(msg.knockForce, 0, 320, 0);
        if (knockForce > 0 && enemy.hp > 0) {
          const kx = clampFinite(msg.knockX, -1, 1, 0);
          const ky = clampFinite(msg.knockY, -1, 1, 0);
          const mult = enemy.isSemiBoss ? 0.14 : enemy.kind === 'brute' ? 0.55 : 1.0;
          enemy.kbVx += kx * knockForce * mult;
          enemy.kbVy += ky * knockForce * mult;
        }

        if (enemy.hp <= 0) {
          room.enemies.delete(enemyId);
          room.totalKills++;
          player.kills++;
          if (enemy.isSemiBoss) {
            room.semiBossesKilled++;
            if (enemy.secretAreaId) {
              room.secretBossDefeated.add(enemy.secretAreaId);
            }
          }
          broadcastRoom(room, {
            type: 'enemy_kill',
            enemyId,
            killerId: player.id,
            x: Math.round(enemy.x),
            y: Math.round(enemy.y),
            kind: enemy.kind,
            isSemiBoss: enemy.isSemiBoss,
            secretAreaId: enemy.secretAreaId,
            totalKills: room.totalKills,
            semiBossesKilled: room.semiBossesKilled,
            secretBossesKilled: room.secretBossDefeated.size,
          });
          if (!room.boss.active && !room.boss.defeated) {
            const stageCfg = getCampaignBoss(room.bossStage);
            if (room.totalKills >= stageCfg.killGoal) {
              awakenBoss(room, 'kills');
            } else if (areAllQuestsComplete(room)) {
              awakenBoss(room, 'quests');
            }
          }
        } else {
          broadcastRoom(room, {
            type: 'enemy_hit',
            enemyId,
            attackerId: player.id,
            hp: enemy.hp,
            actual,
            reduced,
            isCrit: Boolean(msg.isCrit) && !reduced,
          });
        }
      } else if (type === 'dmg_boss') {
        if (!room.boss.active || room.boss.defeated || !player.alive || player.secretAreaId) return;
        const actual = Math.round(clampFinite(msg.damage, 1, 1800, 0));
        if (actual <= 0) return;
        room.boss.hp = Math.max(0, room.boss.hp - actual);
        if (room.boss.hp <= 0) {
          const defeatedStage = room.bossStage;
          const defeatedName = room.boss.name;
          room.bossDefeatedCount++;
          if (defeatedStage < BOSS_STAGE_COUNT) {
            const nextStage = defeatedStage + 1;
            const nextCfg = getCampaignBoss(nextStage);
            room.bossStage = nextStage;
            room.boss.active = false;
            room.boss.defeated = false;
            room.boss.stage = nextCfg.stage;
            room.boss.name = nextCfg.name;
            room.boss.hp = nextCfg.baseHp;
            room.boss.maxHp = nextCfg.baseHp;
            room.boss.summonReason = 'none';
            // Reset all 3 obelisks so players tackle a fresh wave of quests for the next boss!
            for (const ob of room.obelisks) {
              ob.progress = 0;
              ob.completed = false;
              ob.charging = false;
              ob.waveTimer = 0.4;
            }
            broadcastRoom(room, {
              type: 'boss_defeated',
              killerId: player.id,
              killerName: player.name,
              defeatedStage,
              defeatedName,
              nextStage,
              victory: false,
            });
          } else {
            room.boss.defeated = true;
            room.boss.active = false;
            broadcastRoom(room, {
              type: 'boss_defeated',
              killerId: player.id,
              killerName: player.name,
              defeatedStage,
              defeatedName,
              nextStage: BOSS_STAGE_COUNT,
              victory: true,
            });
          }
        } else {
          broadcastRoom(room, {
            type: 'boss_hp',
            hp: room.boss.hp,
            actual,
            attackerId: player.id,
          });
        }
      } else if (type === 'fx') {
        // Relay visual weapon/ability effects to other teammates in the same realm
        const fxKind = typeof msg.fxKind === 'string' && msg.fxKind.length <= 24 ? msg.fxKind : '';
        if (!fxKind) return;
        const maxW = player.secretAreaId && SECRETS[player.secretAreaId] ? SECRETS[player.secretAreaId].w : EXPEDITION_W;
        const maxH = player.secretAreaId && SECRETS[player.secretAreaId] ? SECRETS[player.secretAreaId].h : EXPEDITION_H;
        const payload: Record<string, unknown> = {
          type: 'fx',
          fromId: player.id,
          secretAreaId: player.secretAreaId,
          fxKind,
          x: clampFinite(msg.x, 0, maxW, player.x),
          y: clampFinite(msg.y, 0, maxH, player.y),
          angle: clampFinite(msg.angle, -Math.PI * 2, Math.PI * 2, 0),
          color: clampFinite(msg.color, 0, 0xffffff, 0x63e2ff),
          radius: clampFinite(msg.radius, 0, 260, 16),
        };
        if (typeof msg.x2 === 'number') payload.x2 = clampFinite(msg.x2, 0, maxW, player.x);
        if (typeof msg.y2 === 'number') payload.y2 = clampFinite(msg.y2, 0, maxH, player.y);
        if (typeof msg.vx === 'number') payload.vx = clampFinite(msg.vx, -900, 900, 0);
        if (typeof msg.vy === 'number') payload.vy = clampFinite(msg.vy, -900, 900, 0);
        broadcastRoom(room, payload, player.id);
      } else if (type === 'ping') {
        // League-style ping broadcast with mild cooldown (350ms)
        if (now - player.lastPingAt < 350) return;
        const kind = typeof msg.kind === 'string' && VALID_PINGS.has(msg.kind) ? msg.kind : 'omw';
        player.lastPingAt = now;
        const maxW = player.secretAreaId && SECRETS[player.secretAreaId] ? SECRETS[player.secretAreaId].w : EXPEDITION_W;
        const maxH = player.secretAreaId && SECRETS[player.secretAreaId] ? SECRETS[player.secretAreaId].h : EXPEDITION_H;
        broadcastRoom(room, {
          type: 'ping',
          id: `pg${++room.pingSeq}`,
          fromId: player.id,
          name: player.name,
          kind,
          x: Math.round(clampFinite(msg.x, 0, maxW, player.x)),
          y: Math.round(clampFinite(msg.y, 0, maxH, player.y)),
          secretAreaId: player.secretAreaId,
          color: player.color,
        });
      } else if (type === 'revive') {
        if (!player.alive || player.downed) return;
        const targetId = typeof msg.targetId === 'string' ? msg.targetId : '';
        const target = room.players.get(targetId);
        if (!target || !target.downed || target.id === player.id) return;
        if (target.secretAreaId !== player.secretAreaId) return;
        if (Math.hypot(target.x - player.x, target.y - player.y) > REVIVE_RANGE) return;
        const stepDt = clampFinite(msg.dt, 0.01, 0.25, 0.05);
        target.reviveProgress = Math.min(1, target.reviveProgress + stepDt / REVIVE_SECONDS);
        if (target.reviveProgress >= 1) {
          target.downed = false;
          target.alive = true;
          target.reviveProgress = 0;
          target.hp = Math.max(1, Math.round(target.maxHp * 0.6));
          broadcastRoom(room, {
            type: 'player_revived',
            playerId: target.id,
            playerName: target.name,
            byId: player.id,
            byName: player.name,
            x: Math.round(target.x),
            y: Math.round(target.y),
            secretAreaId: target.secretAreaId,
          });
        }
      } else if (type === 'boss_pos') {
        if (room.boss.active && !room.boss.defeated && !player.secretAreaId) {
          room.boss.x = clampFinite(msg.x, 0, EXPEDITION_W, room.boss.x);
          room.boss.y = clampFinite(msg.y, 0, EXPEDITION_H, room.boss.y);
        }
      }
    });

    ws.on('close', () => {
      room.players.delete(playerId);
      broadcastRoom(room, { type: 'player_leave', playerId });
      destroyRoomIfEmpty(room);
    });

    ws.on('error', () => {
      room.players.delete(playerId);
      destroyRoomIfEmpty(room);
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Iron Bastion multiplayer server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
