# 重启后模型能不能看到 `bash`？（PTC / 预设研究结论）

任务书要求：若重启后模型仍看不到 bash（PTC 模式下是 run_code 里的 tools.bash），
再研究是否要挂进预设，结论写在本文件，不要盲改。以下为装好**之前**做的只读研究。

## 机制（已核实本机安装源码）

1. **注册与可见性**（`@deepseek-ai/dsh-tools/src/index.ts`，asar 内实读）：
   `ctx.tools.register()` 在全局层登记后，每个 agent 的可见工具集 =
   全局注册 ∪ 该作用域注册 − `tools.restrict()` 的 allow/deny 掩码；
   本插件经 profile 补丁 `insert` 一行，属于全局注册，对所有 agent 生效。
   只要没有哪个预设/agent 对该作用域下了不含 `bash` 的 allow 名单，它就可见。
2. **native 与 PTC 共用同一注册表**（`dsh-tools/src/contracts.ts`，
   `ToolExecutionInput.parent` 注释原文）：PTC 执行器选中时，只有带 parent 的
   子派发（即 run_code 内嵌调用）可以执行原生工具名，模型直呼工具名会被拒为
   UNKNOWN_TOOL——这说的是**调用通道**，不是注册表分家。换句话说：同一条
   `bash` 注册，native 会话直接暴露，PTC 会话经 run_code 的工具清单子派发，
   **不需要为 PTC 单独把插件挂进预设**。
3. **官方 bash 在 win32 关闭**（本机实读 `dsh-base/cordis.patch.yml` 281–283 行）：

   ```yaml
   - id: tool-bash
     name: '@deepseek-ai/dsh-tool-bash'
     disabled: !!js process.platform === 'win32'
   ```

   ptc/*standard 等三个预设同样禁用（任务书已核实；预设在 asar 内、rg 进不去，
   我未逐字复读，标「依据任务书」）。因此本插件注册 `bash` **不会**与官方工具重名。
4. **当前桌面会话是 native 传输**：本会话工具列表无 `run_code`，pwsh 等工具直接
   暴露（host Inspect `Tool/listTools` 实测，装插件前无 `bash`，与禁用行一致）。

## 结论

**不需要改任何预设。**插件的 `insert` 行在 profile 层对整个组合生效，
native / PTC 两种传输都会带上这个 `bash`。

## 重启后若仍看不到，按序排查（都只读，先诊断后动手）

1. **Plugins 面板**看 `dsh-git-bash` 行：enabled？有无加载报错？
   apply 阶段解析失败会在日志打出 `dsh-git-bash: no usable Git Bash ...`
   （此时按 README 故障排查设 `DSH_BASH_PATH`）。
2. **host Inspect `Tool/listTools`**（审批外、免费）：
   - 含 `bash` → 注册成功；看不到是会话/预设层限制，走第 3 步；
   - 不含 `bash` → 加载失败，回第 1 步。
3. **作用域限制**：确认该会话的 agent 预设是否用了 `tools.restrict({allow:[...]})`
   名单而没列 `bash`。是 → 需要往该预设名单加 `bash`（这是唯一需要动预设的情形；
   动前先 `dsh --profile desktop --dump-config` 复核组合）。
4. **PTC 会话**：run_code 内的 tools 列表来自同一 toolSet，`bash` 应自动出现；
   不出现则同第 2/3 步。

## 事实出处速查

- 注册表/限制逻辑：app.asar `dsh/node_modules/@deepseek-ai/dsh-tools/src/index.ts`
  （`ToolsService.view()`、`restrict()`）
- PTC 通道语义：同包 `src/contracts.ts`（`ToolExecutionInput.parent` 注释）
- 官方禁用行：app.asar `dsh/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml:281`
- 补丁方言（insert 行为全局层）：dsh-doc skill `references/composition-reference.md`
- 本机环境：`DSH_PROFILE=desktop`，`DSH_PROFILE_DIR=C:\Users\laphe\.dsh\profiles\desktop`，
  dsh CLI 在 `C:\Users\laphe\AppData\Local\deepseek-harness\bin\dsh.ps1`
  （`dsh --profile desktop --dump-config` 可打印组合后的 profile 复核）
- 未逐字核实：ptc 预设补丁原文（依据任务书断言）
