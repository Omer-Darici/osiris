/** Shared shapes of the Ops Center: everything the collector, the API and the panel exchange. */

export type Severity = 0 | 1 | 2 | 3 | 4;

/** One observation on the map, whatever feed it came from. */
export interface Item {
  id: string;
  kind: string;
  /** When it happened, ms. */
  ts: number;
  lat: number;
  lng: number;
  title: string;
  severity: Severity;
  source: string;
  url?: string;
  mag?: number;
  /** Plain facts shown in the popup. */
  data?: Record<string, string | number | boolean | null>;
  /** When the thing is not a point. Coordinates are [lng, lat]. */
  geometry?: { type: string; coordinates: unknown };
}

/** Why a layer shows what it shows. An empty map should never leave that open. */
export type LayerState = 'ok' | 'empty' | 'missing_key' | 'error' | 'stale';

export interface LayerStatus {
  id: string;
  state: LayerState;
  count: number;
  lastOk: number | null;
  lastTry: number | null;
  latencyMs: number | null;
  error: string | null;
  /** The source that answered, when it was not the first choice. */
  fallback: string | null;
  hint?: string;
}

export interface LayerInfo {
  id: string;
  label: string;
  group: string;
  color: string;
  description: string;
  attribution: string;
  plugin?: boolean;
  status?: LayerStatus;
}

export interface Track {
  id: string;
  label: string;
  kind: 'aircraft' | 'ship';
  lat: number;
  lng: number;
  alt: number | null;
  speed: number | null;
  heading: number | null;
  category: string;
  model: string;
  registration: string;
  squawk: string;
}

export type RuleKind = 'quake' | 'zone' | 'squawk' | 'keyword' | 'watch' | 'layer' | 'domain' | 'anomaly';
export const CHANNELS = ['telegram', 'discord', 'email', 'mqtt'] as const;
export type Channel = (typeof CHANNELS)[number];

export interface Rule {
  id: number;
  name: string;
  kind: RuleKind;
  enabled: boolean;
  cooldownMin: number;
  channels: Channel[];
  params: {
    minMag?: number;
    lat?: number;
    lng?: number;
    radiusKm?: number;
    polygon?: [number, number][];
    target?: 'aircraft' | 'military' | 'ship' | 'any';
    words?: string[];
    layer?: string;
    minSeverity?: number;
  };
}

export interface Alarm {
  id: number;
  ruleId: number | null;
  ts: number;
  title: string;
  body: string;
  lat: number | null;
  lng: number | null;
  severity: Severity;
  read: boolean;
}

export interface Settings {
  quietFrom: string;
  quietTo: string;
  /** Alarms at or above this severity are sent even in quiet hours. */
  quietBypass: Severity;
  retentionDays: number;
  briefHour: number;
  briefEnabled: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  quietFrom: '', quietTo: '', quietBypass: 4, retentionDays: 7, briefHour: 8, briefEnabled: true,
};
