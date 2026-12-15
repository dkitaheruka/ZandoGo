import { api } from './api';

// v2 clears older entries where a failed translation could be cached as the source text.
const cachePrefix = 'zandogo_ui_translations_v2:';

function readCache(language: string): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(`${cachePrefix}${language}`) || '{}');
  } catch {
    return {};
  }
}

function writeCache(language: string, cache: Record<string, string>) {
  try {
    localStorage.setItem(`${cachePrefix}${language}`, JSON.stringify(cache));
  } catch {
    // Translation still works when browser storage is unavailable.
  }
}

export function translateInterface(language: string, onUnavailable: () => void): () => void {
  const target = language.trim();
  if (!target || /^(fr|français|francais)$/i.test(target)) return () => undefined;

  const cache = readCache(target);
  const textRecords = new Map<Text, { source: string; rendered: string }>();
  const attributeRecords = new Map<Element, Map<string, { source: string; rendered: string }>>();
  const pendingJobs = new Map<string, Array<() => void>>();
  const inFlight = new Set<string>();
  let active = true;
  let scheduled = false;
  let pumping = false;

  const addJob = (source: string, job: () => void) => {
    const jobs = pendingJobs.get(source) || [];
    jobs.push(job);
    pendingJobs.set(source, jobs);
  };

  const pump = async () => {
    if (!active || pumping) return;
    pumping = true;
    try {
      while (active) {
        // Keep prompts small enough for providers with strict output limits.
        const batch = [...pendingJobs.keys()].filter((source) => !inFlight.has(source)).slice(0, 12);
        if (!batch.length) break;
        batch.forEach((source) => inFlight.add(source));
        try {
          const { data } = await api.post<{ translations: string[] }>('/assistant/translate-interface', {
            language: target,
            texts: batch,
          });
          if (!active) return;
          batch.forEach((source, index) => {
            const translated = data.translations?.[index]?.trim() || source;
            cache[source] = translated;
            pendingJobs.get(source)?.forEach((job) => job());
            pendingJobs.delete(source);
          });
          writeCache(target, cache);
        } catch {
          pendingJobs.clear();
          if (active) onUnavailable();
          return;
        } finally {
          batch.forEach((source) => inFlight.delete(source));
        }
      }
    } finally {
      pumping = false;
      if (active && [...pendingJobs.keys()].some((source) => !inFlight.has(source))) void pump();
    }
  };

  const collect = () => {
    scheduled = false;
    if (!active) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;

    while ((node = walker.nextNode())) {
      const text = node as Text;
      const parent = text.parentElement;
      if (!parent || parent.closest('script,style,noscript,code,pre,textarea,[data-no-translate]')) continue;
      if (!text.data.trim()) continue;

      let record = textRecords.get(text);
      if (record && text.data === record.rendered) continue;
      if (record && text.data !== record.source) record.source = text.data;
      else if (!record) {
        record = { source: text.data, rendered: '' };
        textRecords.set(text, record);
      }

      const source = record.source;
      const key = source.trim();
      if (!key) continue;
      if (cache[key] !== undefined) {
        record.rendered = `${source.slice(0, source.indexOf(key))}${cache[key]}${source.slice(source.indexOf(key) + key.length)}`;
        text.data = record.rendered;
        continue;
      }

      addJob(key, () => {
        if (!record || !text.isConnected || text.data !== record.source) return;
        const leading = source.match(/^\s*/)?.[0] || '';
        const trailing = source.match(/\s*$/)?.[0] || '';
        record.rendered = `${leading}${cache[key] ?? key}${trailing}`;
        text.data = record.rendered;
      });
    }

    document.querySelectorAll('input[placeholder],input[type="button"][value],input[type="submit"][value],textarea[placeholder],[aria-label],[title],[alt],option').forEach((element) => {
      if (element.closest('[data-no-translate]')) return;
      const attributes = ['placeholder', 'aria-label', 'title', 'alt'];
      if (element instanceof HTMLInputElement && ['button', 'submit'].includes(element.type)) attributes.push('value');
      for (const name of attributes) {
        const current = element.getAttribute(name);
        if (!current?.trim()) continue;
        let records = attributeRecords.get(element);
        if (!records) {
          records = new Map();
          attributeRecords.set(element, records);
        }
        let record = records.get(name);
        if (record && current === record.rendered) continue;
        if (record && current !== record.source) record.source = current;
        else if (!record) {
          record = { source: current, rendered: '' };
          records.set(name, record);
        }

        const source = record.source.trim();
        if (!source) continue;
        if (cache[source] !== undefined) {
          record.rendered = cache[source];
          element.setAttribute(name, record.rendered);
          continue;
        }
        addJob(source, () => {
          if (!record || !element.isConnected || element.getAttribute(name) !== record.source) return;
          record.rendered = cache[source] ?? source;
          element.setAttribute(name, record.rendered);
        });
      }
    });

    void pump();
  };

  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    window.setTimeout(collect, 120);
  };

  const observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  schedule();

  return () => {
    active = false;
    observer.disconnect();
    for (const [node, record] of textRecords) {
      if (node.isConnected && record.rendered && node.data === record.rendered) node.data = record.source;
    }
    for (const [element, attrs] of attributeRecords) {
      if (!element.isConnected) continue;
      attrs.forEach((record, name) => {
        if (record.rendered && element.getAttribute(name) === record.rendered) element.setAttribute(name, record.source);
      });
    }
  };
}
