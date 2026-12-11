// The logger's source-map lookup (DESIGN.md section 9): a matched rule (its
// ruleset id and rule id) to the filter, list and line it came from. Static
// rules through rulesets/map/<id>.txt.gz; dynamic ids by owner range: the
// firewall rule, a user filter line, a subscribed list's or a list update's
// stored map (in their compile units). Caches live as long as the page and
// are dropped when the configuration they come from changes.

import { DYNAMIC_RULESET, ownerOf, parseMapLine, pickSources, SESSION_RULESET, type MapSource, type Owner } from '../../shared/attribution.ts';
import { getEffectiveFirewall } from '../../shared/firewallStore.ts';
import { idbGet } from '../../shared/idb.ts';
import { loadRulesetIndex } from '../../shared/rulesets.ts';
import { getSubscriptions, KEYS } from '../../shared/storage.ts';
import { compileFirewallWithSources } from '../../sw/firewall/compile.ts';
import { t } from '../i18n.ts';

type Rule = chrome.declarativeNetRequest.Rule;

export type Tier = 1 | 2 | 3;

export interface Attribution {
  tier: Tier;
  owner: Owner['kind'];
  /** As the browser names it: a ruleset id, `_dynamic` or `_session`. */
  ruleset: string;
  ruleId: number;
  /** The rule's action type, when known. */
  action?: string;
  /** Where the filter is: a list's title, "My filters", a subscription, "Firewall", … */
  list: string;
  line?: number;
  /** The filter text, the firewall rule, or a description. */
  filter: string;
  /** Other filters merged into the same rule. */
  merged?: number;
}

interface Unit {
  dnr: Rule[];
  map?: string[];
  title?: string;
  url?: string;
  slot?: number;
}

/** Text of a gzip file in the package, split into lines; undefined if missing. */
async function packagedLines(path: string): Promise<string[] | undefined> {
  const res = await fetch(chrome.runtime.getURL(path)).catch(() => undefined);
  if (!res?.ok || !res.body) return undefined;
  const text = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).text();
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export class Resolver {
  private maps = new Map<string, Promise<string[] | undefined>>();
  private actions = new Map<string, Promise<Map<number, string>>>();
  private units = new Map<string, Promise<Unit | undefined>>();
  private titles?: Promise<Map<string, string>> | undefined;
  private firewall?: Promise<{ rules: Rule[]; sources: string[][] }> | undefined;
  private dynamic?: Promise<Map<number, Rule>> | undefined;
  private session?: Promise<Map<number, Rule>> | undefined;

  /** Drops what depends on the changed storage keys. */
  changed(keys: readonly string[]): void {
    if (keys.some((k) => k === 'firewall.permanent' || k === 'tmp.firewall')) this.firewall = undefined;
    if (keys.some((k) => k === KEYS.reconciler)) {
      this.dynamic = undefined;
      this.session = undefined;
      this.units.clear();
    }
  }

  private listTitles(): Promise<Map<string, string>> {
    this.titles ??= loadRulesetIndex().then((index) => {
      const m = new Map<string, string>();
      for (const rs of index.rulesets) {
        m.set(`ruleset:${rs.id}`, rs.title);
        for (const l of rs.lists ?? []) m.set(l.id, l.title);
      }
      return m;
    });
    return this.titles;
  }

  private map(ruleset: string): Promise<string[] | undefined> {
    let p = this.maps.get(ruleset);
    if (!p) {
      p = packagedLines(`rulesets/map/${ruleset}.txt.gz`);
      this.maps.set(ruleset, p);
    }
    return p;
  }

  /** Action types of a static ruleset's rules, by id (its packaged JSON, read once). */
  private staticActions(ruleset: string): Promise<Map<number, string>> {
    let p = this.actions.get(ruleset);
    if (!p) {
      const path = (chrome.runtime.getManifest().declarative_net_request?.rule_resources ?? []).find((r) => r.id === ruleset)?.path;
      p = (path ? fetch(chrome.runtime.getURL(path)).then((r) => r.json() as Promise<Rule[]>) : Promise.resolve([] as Rule[]))
        .then((rules) => new Map(rules.map((r) => [r.id, r.action.type as string])))
        .catch(() => new Map<number, string>());
      this.actions.set(ruleset, p);
    }
    return p;
  }

  private unit(key: string): Promise<Unit | undefined> {
    let p = this.units.get(key);
    if (!p) {
      p = idbGet<Unit>('listUnits', key).catch(() => undefined);
      this.units.set(key, p);
    }
    return p;
  }

  private dynamicRules(): Promise<Map<number, Rule>> {
    this.dynamic ??= chrome.declarativeNetRequest.getDynamicRules().then((rs) => new Map(rs.map((r) => [r.id, r])));
    return this.dynamic;
  }

  private sessionRules(): Promise<Map<number, Rule>> {
    this.session ??= chrome.declarativeNetRequest.getSessionRules().then((rs) => new Map(rs.map((r) => [r.id, r])));
    return this.session;
  }

  private compiledFirewall(): Promise<{ rules: Rule[]; sources: string[][] }> {
    this.firewall ??= getEffectiveFirewall().then((rules) => {
      try {
        return compileFirewallWithSources(rules);
      } catch {
        return { rules: [], sources: [] };
      }
    });
    return this.firewall;
  }

  /** A unit's filters for one of its rules. */
  private async fromUnit(key: string, ruleId: number): Promise<{ sources: MapSource[]; unit?: Unit }> {
    const unit = await this.unit(key);
    if (!unit) return { sources: [] };
    const i = unit.dnr.findIndex((r) => r.id === ruleId);
    return { sources: i >= 0 ? parseMapLine(unit.map?.[i]) : [], unit };
  }

  /** The filters a rule came from (empty when it has no map), and its action. */
  async sources(ruleset: string, ruleId: number): Promise<{ sources: MapSource[]; action?: string }> {
    const owner = ownerOf(ruleset, ruleId);
    switch (owner.kind) {
      case 'static': {
        const [lines, actions] = await Promise.all([this.map(ruleset), this.staticActions(ruleset)]);
        const action = actions.get(ruleId);
        return { sources: parseMapLine(lines?.[ruleId - 1]), ...(action ? { action } : {}) };
      }
      case 'user':
        return { sources: (await this.fromUnit('user', ruleId)).sources, ...(await this.dynamicAction(ruleId)) };
      case 'subscription': {
        const sub = (await getSubscriptions()).find((s) => s.slot === owner.slot);
        return { sources: sub ? (await this.fromUnit(`sub:${sub.url}`, ruleId)).sources : [], ...(await this.dynamicAction(ruleId)) };
      }
      case 'update': {
        const rs = (await loadRulesetIndex()).rulesets[owner.rulesetIndex];
        return { sources: rs ? (await this.fromUnit(`bundled:${rs.id}`, ruleId)).sources : [], ...(await this.dynamicAction(ruleId)) };
      }
      default:
        return ruleset === SESSION_RULESET ? this.sessionAction(ruleId).then((a) => ({ sources: [], ...a })) : { sources: [], ...(await this.dynamicAction(ruleId)) };
    }
  }

  private async dynamicAction(ruleId: number): Promise<{ action?: string }> {
    const r = (await this.dynamicRules()).get(ruleId);
    return r ? { action: r.action.type } : {};
  }

  private async sessionAction(ruleId: number): Promise<{ action?: string }> {
    const r = (await this.sessionRules()).get(ruleId);
    return r ? { action: r.action.type } : {};
  }

  /** The full answer for one matched rule and request. */
  async resolve(ruleset: string, ruleId: number, url: string, page: string | undefined, tier: Tier): Promise<Attribution> {
    const owner = ownerOf(ruleset, ruleId);
    const base = { tier, owner: owner.kind, ruleset, ruleId };
    const { sources, action } = await this.sources(ruleset, ruleId);
    const withAction = action ? { action } : {};
    const fromSources = async (fallbackList: string): Promise<Attribution> => {
      const [first, ...rest] = pickSources(sources, url, page);
      if (!first) return { ...base, ...withAction, list: fallbackList, filter: t('logRuleN', ruleId) };
      const titles = await this.listTitles();
      return {
        ...base,
        ...withAction,
        list: owner.kind === 'user' ? t('logMyFilters') : owner.kind === 'subscription' ? fallbackList : (titles.get(first.list) ?? first.list),
        line: first.line,
        filter: first.text,
        ...(rest.length ? { merged: rest.length } : {}),
      };
    };
    switch (owner.kind) {
      case 'static': {
        const titles = await this.listTitles();
        return fromSources(titles.get(`ruleset:${ruleset}`) ?? ruleset);
      }
      case 'user':
        return fromSources(t('logMyFilters'));
      case 'subscription': {
        const sub = (await getSubscriptions()).find((s) => s.slot === owner.slot);
        const unit = sub ? await this.unit(`sub:${sub.url}`) : undefined;
        return fromSources(unit?.title ?? sub?.url ?? t('logSubscription'));
      }
      case 'update': {
        const a = await fromSources(t('logListUpdate'));
        return { ...a, list: `${a.list} (${t('logUpdated')})` };
      }
      case 'firewall': {
        const fw = await this.compiledFirewall();
        const i = fw.rules.findIndex((r) => r.id === ruleId);
        const current = (await this.dynamicRules()).get(ruleId);
        const same = i >= 0 && current !== undefined && JSON.stringify(current.condition) === JSON.stringify(fw.rules[i]!.condition);
        return { ...base, ...withAction, list: t('logFirewall'), filter: same ? fw.sources[i]!.join(' · ') : t('logFirewallChanged') };
      }
      case 'site': {
        const r = (await this.dynamicRules()).get(ruleId);
        const c = r?.condition;
        const where = [...(c?.requestDomains ?? []), ...(c?.initiatorDomains ?? []), ...(c?.topDomains ?? [])];
        return { ...base, ...withAction, list: t('logSiteSwitch'), filter: where.length ? where.join(', ') : t('logRuleN', ruleId) };
      }
      default: {
        const label: Record<string, string> = {
          blockade: t('logBlockade'),
          'list-fetch': t('logListFetch'),
          strict: t('logStrict'),
          privacy: t('logPrivacy'),
          tab: t('logTabOverride'),
          doctor: t('logDoctor'),
          proceed: t('logProceed'),
        };
        return { ...base, ...withAction, list: label[owner.kind] ?? (ruleset === DYNAMIC_RULESET ? t('logDynamic') : ruleset), filter: t('logRuleN', ruleId) };
      }
    }
  }
}
