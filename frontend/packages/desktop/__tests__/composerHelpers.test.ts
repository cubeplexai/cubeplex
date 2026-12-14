import { describe, expect, it } from 'vitest'
import {
  buildSlashCommandItems,
  filterSlashCommands,
  formatFileSize,
  presetDisplayLabel,
  reasoningFromThinking,
  reasoningLevels,
  type WorkspacePresetSummary,
} from '../renderer/src/lib/composerHelpers'

describe('composerHelpers', () => {
  it('computes reasoning levels and converts thinking level to ReasoningControl', () => {
    const preset: WorkspacePresetSummary = {
      key: 'pro',
      kind: 'tier',
      primary: 'anthropic/claude-opus-4',
      description: 'Pro tier',
      is_default: true,
      model_display_name: 'Claude Opus 4',
      reasoning_modes: ['off', 'on', 'auto'],
      reasoning_efforts: ['low', 'medium', 'high'],
    }
    expect(reasoningLevels(preset)).toEqual(['default', 'off', 'low', 'medium', 'high', 'auto'])
    expect(reasoningFromThinking('default')).toBeNull()
    expect(reasoningFromThinking('off')).toEqual({ mode: 'off', summary: 'none' })
    expect(reasoningFromThinking('high')).toEqual({
      mode: 'on',
      effort: 'high',
      summary: 'none',
    })
    expect(presetDisplayLabel(preset)).toBe('Claude Opus 4')
  })

  it('builds and filters slash command items for skills, MCP connectors, and /compact', () => {
    const items = buildSlashCommandItems(
      [
        {
          install_id: 's1',
          skill_id: 'sk1',
          name: 'code-review',
          description: 'Review PR diffs',
          installed_version: '1.0',
          enabled: true,
          scope: 'workspace',
        },
        {
          install_id: 's2',
          skill_id: 'sk2',
          name: 'disabled-skill',
          description: 'Should be skipped',
          installed_version: '1.0',
          enabled: false,
          scope: 'workspace',
        },
      ],
      [
        {
          usable: true,
          template: {
            name: 'GitHub',
            slug: 'github',
            description: 'GitHub issues and PRs',
          },
          install: {
            connector_id: 'm1',
            tool_count: 12,
          },
          workspace_state: { enabled: true },
        } as never,
      ],
    )
    expect(items.map((i) => i.name)).toEqual(['/compact', '/code-review', 'GitHub'])
    expect(filterSlashCommands(items, '/rev').map((i) => i.name)).toEqual(['/code-review'])
    expect(filterSlashCommands(items, 'github').map((i) => i.name)).toEqual(['GitHub'])
    expect(formatFileSize(512)).toBe('512 B')
    expect(formatFileSize(2048)).toBe('2.0 KB')
    expect(formatFileSize(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})
