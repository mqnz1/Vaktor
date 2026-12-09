import React from 'react';
import { Box, Text, useInput } from 'ink';
import type { ProviderId } from '../../thinking/types.js';
import { ECHO_MODELS, echoFamily } from '../../providers/echo.js';
import { PROVIDER_CATALOGS, PROVIDER_LABELS, qualifyModelId } from '../../providers/registry.js';

type View = 'models' | 'providers';
type Filter = 'all' | 'echo';
type ProviderFilter = Exclude<Filter, 'all'>;
const VISIBLE = 18;

interface ModelMenuProps {
  currentModelId: string;
  isAutoMode: boolean;
  onSelect: (modelId: string) => void;
  onClose: () => void;
  rows?: number;
}

interface MenuEntry {
  id: string;
  label: string;
  description: string;
  separator?: boolean;
  important?: boolean;
}

// Campos que o menu realmente usa (ModelInfo e OpenRouterModel satisfazem)
interface MenuModel {
  id: string;
  name: string;
  costPer1kTokensInput: number;
  contextWindow: number;
}

const PROVIDERS: Array<{
  id: ProviderFilter;
  name: string;
  envKey: string;
  note: string;
}> = [
  { id: 'echo', name: PROVIDER_LABELS.echo, envKey: 'ECHO_API_KEY', note: 'Anthropic · OpenAI · Gemini' },
];

function buildModelsList(filter: Filter): MenuEntry[] {
  const entries: MenuEntry[] = [
    { id: 'auto', label: 'Auto', description: 'Router picks the best model' },
  ];

  const sections: Array<{
    label: string;
    provider: ProviderFilter;
    models: readonly MenuModel[];
  }> = [];
  if (filter === 'all' || filter === 'echo') {
    const families = ['Anthropic', 'OpenAI', 'Gemini'] as const;
    for (const family of families) {
      const models = ECHO_MODELS.filter(m => echoFamily(m.id) === family);
      if (models.length > 0) {
        sections.push({
          label: `─ ${PROVIDER_LABELS.echo} · ${family} ─`,
          provider: 'echo',
          models,
        });
      }
    }
  }

  for (const section of sections) {
    if (section.models.length === 0) continue;
    entries.push({ id: `sep:${section.label}`, label: section.label, description: '', separator: true });
    for (const m of section.models) {
      entries.push({
        id: qualifyModelId(section.provider, m.id),
        label: m.name,
        description: `$${m.costPer1kTokensInput.toFixed(5)}/1k · ctx ${(m.contextWindow / 1000).toFixed(0)}k`,
      });
    }
  }
  return entries;
}

function buildProvidersList(): MenuEntry[] {
  return PROVIDERS.map(p => {
    const hasKey = Boolean(process.env[p.envKey]);
    const count = PROVIDER_CATALOGS[p.id as ProviderId].length;
    return {
      id: p.id,
      label: p.name,
      description: hasKey
        ? `${count} modelos · chave ✓ · ${p.note}`
        : `${count} modelos · chave ✗ · configure ${p.envKey} para usar este provedor`,
      important: !hasKey,
    };
  });
}

export function ModelMenu({ currentModelId, isAutoMode, onSelect, onClose, rows: rowsProp }: ModelMenuProps): React.ReactElement {
  const [view, setView] = React.useState<View>('models');
  const [filter, setFilter] = React.useState<Filter>('all');
  const [cursor, setCursor] = React.useState(0);

  const models = React.useMemo(() => buildModelsList(filter), [filter]);
  const providers = React.useMemo(() => buildProvidersList(), []);
  const items = view === 'models' ? models : providers;
  const activeId = isAutoMode ? 'auto' : currentModelId;

  // Quantas linhas cabem sem empurrar o prompt para fora da tela.
  const rows = rowsProp || process.stdout.rows || 40;
  const visibleRows = Math.max(6, Math.min(VISIBLE, rows - 16));

  React.useEffect(() => {
    setCursor(0);
  }, [view, filter]);

  // Setas pulam os separadores de seção (não são selecionáveis).
  const moveCursor = (delta: number): void => {
    let next = cursor;
    for (;;) {
      next += delta;
      if (next < 0 || next >= items.length) return;
      const entry = items[next];
      if (entry && !entry.separator && !entry.id.startsWith('sep')) {
        setCursor(next);
        return;
      }
    }
  };

  useInput((_, key) => {
    if (key.upArrow)    moveCursor(-1);
    if (key.downArrow)  moveCursor(1);
    // SHIFT (TAB como alternativa de terminal) alterna modelos ↔ provedores
    if (key.shift || key.tab) {
      setCursor(0);
      setView(v => (v === 'models' ? 'providers' : 'models'));
      return;
    }
    if (key.return) {
      const entry = items[cursor];
      if (!entry) return;
      if (view === 'providers' && entry.id !== 'auto') {
        setFilter(entry.id as Filter);
        setView('models');
        return;
      }
      if (!entry.separator && !entry.id.startsWith('sep')) {
        onSelect(entry.id);
      }
    }
    if (key.escape) onClose();
  });

  // Janela de scroll ao redor do cursor
  const start = Math.max(0, Math.min(cursor - Math.floor(visibleRows / 2), items.length - visibleRows));
  const visibleItems = items.slice(Math.max(0, start), Math.max(0, start) + visibleRows);
  const cursorOffset = cursor - start;

  return (
    <Box paddingX={1} flexShrink={0}>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="gray"
        paddingX={1}
        width="100%"
        overflow="hidden"
      >
        <Box gap={1}>
          <Text bold color="cyan" wrap="truncate-end">{view === 'models' ? 'Models' : 'Providers'}</Text>
          {view === 'models' && filter !== 'all' && (
            <Text dimColor wrap="truncate-end">[{PROVIDERS.find(p => p.id === filter)?.name ?? ''}]</Text>
          )}
          <Text dimColor wrap="truncate-end">
            {view === 'models'
              ? '↑↓ move · enter select · tab providers · esc close'
              : '↑↓ move · enter filter · tab models · esc close'}
          </Text>
        </Box>

        {visibleItems.map((entry, i) => {
          const isCursor = i === cursorOffset;
          const isActive = view === 'models' && entry.id === activeId;

          if (entry.separator) {
            return (
              <Box key={entry.id}>
                <Text dimColor wrap="truncate-end">{entry.label}</Text>
              </Box>
            );
          }

          return (
            <Box key={entry.id} gap={1}>
              <Text {...(isCursor ? { color: 'cyan' } : {})} dimColor={!isCursor}>
                {isCursor ? '›' : ' '}
              </Text>
              <Text
                bold={isActive || isCursor}
                {...(isActive ? { color: 'cyan' } : {})}
                dimColor={!isCursor && !isActive}
                wrap="truncate-end"
              >
                {entry.label}{isActive ? ' ←' : ''}
              </Text>
              {entry.important && (
                <Text dimColor bold>IMPORTANTE</Text>
              )}
              <Text dimColor wrap="truncate-end">{entry.description}</Text>
            </Box>
          );
        })}
        {items.length > visibleRows && (
          <Box>
            <Text dimColor wrap="truncate-end">
              {`${start > 0 ? '↑ mais · ' : ''}${start + visibleRows < items.length ? '↓ mais · ' : ''}${cursor + 1}/${items.length}`}
            </Text>
          </Box>
        )}
      </Box>
    </Box>
  );
}
