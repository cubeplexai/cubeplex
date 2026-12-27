import type { SidebarsConfig } from '@docusaurus/plugin-content-docs';

const sidebars: SidebarsConfig = {
  docs: [
    'intro',
    {
      type: 'category',
      label: 'Changelog',
      items: [
        'changelog/0.12.0',
        'changelog/0.11.0',
        'changelog/0.10.0',
        'changelog/0.9.5',
        'changelog/0.9.4',
        'changelog/0.9.3',
        'changelog/0.9.2',
        'changelog/0.9.1',
        'changelog/0.9.0',
      ],
    },
    {
      type: 'category',
      label: 'Getting Started',
      collapsed: false,
      items: [
        'getting-started/quick-start',
        'getting-started/core-concepts',
        'getting-started/workspace-setup',
        'desktop/overview',
        'desktop/browser-control',
        'desktop/computer-control',
      ],
    },
    {
      type: 'category',
      label: 'Guides',
      items: [
        {
          type: 'category',
          label: 'Conversations',
          items: [
            'guides/conversations/basics',
            'guides/conversations/attachments',
            'guides/conversations/artifacts',
            'guides/conversations/model-selection',
            'guides/conversations/topics',
            'guides/conversations/group-chats',
            'guides/conversations/sandboxes',
          ],
        },
        {
          type: 'category',
          label: 'Skills',
          items: [
            'guides/skills/overview',
            'guides/skills/discover-and-install',
            'guides/skills/managing-skills',
          ],
        },
        {
          type: 'category',
          label: 'Memory',
          items: [
            'guides/memory/overview',
            'guides/memory/using-memory',
            'guides/memory/managing-memory',
          ],
        },
        {
          type: 'category',
          label: 'MCP Tools',
          items: [
            'guides/mcp/overview',
            'guides/mcp/enabling-connectors',
            'guides/mcp/using-tools',
          ],
        },
        {
          type: 'category',
          label: 'Automation',
          items: [
            'guides/automation/scheduled-tasks',
            'guides/automation/event-triggers',
          ],
        },
        {
          type: 'category',
          label: 'IM Connectors',
          items: [
            'guides/im/overview',
            'guides/im/feishu',
            'guides/im/slack',
            'guides/im/dingtalk',
            'guides/im/teams',
            'guides/im/discord',
            'guides/im/wecom',
          ],
        },
        {
          type: 'category',
          label: 'Account',
          items: ['guides/account/profile'],
        },
      ],
    },
    {
      type: 'category',
      label: 'Deployment',
      items: [
        'deployment/overview',
        'deployment/docker-compose',
        'deployment/kubernetes',
        'deployment/backend-config',
      ],
    },
    {
      type: 'category',
      label: 'Administration',
      items: [
        'admin/models',
        'admin/members',
        'admin/mcp-connectors',
        'admin/skills-management',
        'admin/sandbox',
        'admin/cost-tracking',
        'admin/editions',
        'admin/authentication',
      ],
    },
  ],
};

export default sidebars;
