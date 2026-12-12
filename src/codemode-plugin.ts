import { Plugin } from "@opencode/plugin"

// Puts every registered tool behind Code Mode, so the model reaches tools only through the `execute`
// tool and finds them with Code Mode's `search(...)`. In 2.5.1 the built-ins (read, edit, write, shell,
// grep, glob, webfetch, websearch, skill, subagent, question, ...) and the bundled plugins
// (cloudflare-artifacts, opencode-mobile-notifications) register `options.codemode: false`, which keeps
// them as direct top-level tool definitions. `experimental.full_codemode` would move some of them into
// Code Mode but pins them in the catalog (shown up front) and hides grep, glob and webfetch entirely,
// so it is not used.
//
// Tool transforms replay in registration order on every rebuild. This plugin is passed last in
// `plugins: [...]`, after the built-in tool plugins and the bundled plugins, so its update runs last.
export const codemodeAllToolsPlugin = Plugin.define({
  id: "codemode-all-tools",
  async setup(ctx) {
    await ctx.tool.transform((tools) => {
      for (const tool of tools.list()) {
        if (tool.options?.codemode !== false) continue
        tools.update(tool.id, (draft) => {
          if (draft.options?.codemode === false) {
            draft.options = { ...draft.options, codemode: true }
          }
        })
      }
    })
  },
})
