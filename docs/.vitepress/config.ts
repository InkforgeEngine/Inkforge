import { defineConfig } from 'vitepress'

// GitHub Pages serves project sites under /<repo>/. Override with DOCS_BASE when
// the repository name differs, or set DOCS_BASE=/ for a user/organisation site.
const repoName = process.env.GITHUB_REPOSITORY?.split('/')[1]
const base = process.env.DOCS_BASE ?? (repoName ? `/${repoName}/` : '/')

const guideSidebar = [
  {
    text: 'Start Here',
    items: [
      { text: 'What is Inkforge?', link: '/guide/' },
      { text: 'Install & run', link: '/guide/install' },
      { text: 'Play & controls', link: '/guide/controls' }
    ]
  },
  {
    text: 'Build Your World',
    items: [
      { text: 'Inkforge Studio', link: '/guide/studio' },
      { text: 'Terrain & materials', link: '/guide/terrain' },
      { text: 'Dimensions & pocket spaces', link: '/guide/dimensions' },
      { text: 'Assets & packs', link: '/guide/assets' }
    ]
  },
  {
    text: 'Author Your Game',
    items: [
      { text: 'Create a game in Studio', link: '/guide/creator-workflow' },
      { text: 'Gameplay UI & HUDs', link: '/guide/gameplay-ui' },
      { text: 'RPG catalogs & hotbar', link: '/guide/rpg' },
      { text: 'AI authoring & runtime', link: '/guide/ai' },
      { text: 'NPCs, dialogue & narrative', link: '/guide/npcs' }
    ]
  }
]

export default defineConfig({
  title: 'Inkforge',
  titleTemplate: ':title · Inkforge',
  description:
    'Build a landscape, author RPG content, attach Lua to objects and host multiplayer realms — all without closing the editor.',
  base,
  cleanUrls: true,
  lastUpdated: true,
  // Exclude legacy flat docs so they do not duplicate or collide with the new site layout.
  srcExclude: [
    'README.md',
    'assets.md',
    'configuration.md',
    'dimensions.md',
    'implementation.md',
    'lua.md',
    'lua-gameplay-systems.md',
    'resources.md',
    'rpg.md',
    'atlas-example.yaml'
  ],

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}favicon.svg` }],
    ['meta', { name: 'theme-color', content: '#d97706' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:title', content: 'Inkforge — build worlds and RPGs with Lua' }],
    [
      'meta',
      {
        property: 'og:description',
        content:
          'Desktop world editor, Lua gameplay runtime, YamAssetStudio assets, dungeons, pocket dimensions and multiplayer realms.'
      }
    ]
  ],

  markdown: {
    theme: { light: 'github-light', dark: 'github-dark' },
    lineNumbers: false
  },

  themeConfig: {
    logo: {
      light: '/logo-light.svg',
      dark: '/logo-dark.svg'
    },
    siteTitle: 'Inkforge',

    search: {
      provider: 'local'
    },

    outline: {
      level: [2, 3],
      label: 'On this page'
    },

    editLink: {
      pattern: 'https://github.com/InkforgeEngine/Inkforge/edit/develop/docs/:path',
      text: 'Edit this page'
    },

    socialLinks: [
      { icon: 'github', link: 'https://github.com/InkforgeEngine/Inkforge' }
    ],

    footer: {
      message: 'Inkforge · build worlds, RPGs and multiplayer realms with Lua',
      copyright: 'MIT SDK · GPL-3.0 WebLuaBridge'
    },

    nav: [
      { text: 'Guide', link: '/guide/', activeMatch: '^/guide/' },
      { text: 'Lua', link: '/lua/', activeMatch: '^/lua/' },
      { text: 'Multiplayer', link: '/multiplayer/', activeMatch: '^/multiplayer/' },
      { text: 'Reference', link: '/reference/', activeMatch: '^/reference/' },
      { text: 'Development', link: '/engine/', activeMatch: '^/engine/' }
    ],

    sidebar: {
      '/guide/': guideSidebar,

      '/lua/': [
        {
          text: 'Lua Scripting',
          items: [
            { text: 'Overview', link: '/lua/' },
            { text: 'Lifecycle & modules', link: '/lua/lifecycle' },
            { text: 'Entities, world & signals', link: '/lua/world' },
            { text: 'Gameplay systems & chat', link: '/lua/gameplay' },
            { text: 'Networking & permissions', link: '/lua/networking' }
          ]
        }
      ],

      '/multiplayer/': [
        {
          text: 'Multiplayer & Hosting',
          items: [
            { text: 'Overview', link: '/multiplayer/' },
            { text: 'Configuration & files', link: '/multiplayer/configuration' },
            { text: 'Remote authoring & maintenance', link: '/multiplayer/remote-authoring' },
            { text: 'Administration & RCON', link: '/multiplayer/administration' }
          ]
        }
      ],

      '/reference/': [
        {
          text: 'Reference',
          items: [
            { text: 'Overview', link: '/reference/' },
            { text: 'Keybindings', link: '/reference/keybindings' },
            { text: 'File & folder layout', link: '/reference/layout' }
          ]
        }
      ],

      '/engine/': [
        {
          text: 'Development (contributors)',
          items: [
            { text: 'Overview', link: '/engine/' },
            { text: 'Architecture & measurements', link: '/engine/implementation' },
            { text: 'Resource system & caching', link: '/engine/resources' },
            { text: 'Independent content sources', link: '/engine/content-sources' },
            { text: 'Content architecture', link: '/engine/content-architecture' },
            { text: 'Gateway worlds', link: '/engine/gateway-worlds' },
            { text: 'M5 verification', link: '/engine/m5-verification' },
            { text: 'M6 verification', link: '/engine/m6-verification' },
            { text: 'CI & rolling releases', link: '/engine/ci' }
          ]
        }
      ]
    },

    docFooter: {
      prev: 'Previous',
      next: 'Next'
    }
  }
})
