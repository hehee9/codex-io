import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { applyEdits, modify, parse } from 'jsonc-parser';

const [action, configPath, hooksPath, nodePath, serverPath] = process.argv.slice(2);
const start = '# chrome-io managed start';
const end = '# chrome-io managed end';
const originalConfig = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
const newline = originalConfig.includes('\r\n') ? '\r\n' : '\n';
const block = new RegExp(`(^|\\r?\\n)${start}\\r?\\n[\\s\\S]*?\\r?\\n${end}(\\r?\\n|$)`, 'g');
const matches = [...originalConfig.matchAll(block)];
if (matches.length > 1 || (originalConfig.includes(start) !== originalConfig.includes(end)) ||
    ((originalConfig.includes(start) || originalConfig.includes(end)) && matches.length !== 1)) {
  throw new Error('Could not locate the start and end markers for the chrome-io configuration.');
}
if (matches.length && !/^\r?\n?# chrome-io managed start\r?\n\[mcp_servers\.chrome_io\]\r?\ncommand = "(?:[^"\\]|\\.)*"\r?\nargs = \["(?:[^"\\]|\\.)*"\]\r?\n# chrome-io managed end(?:\r?\n)?$/.test(matches[0][0])) {
  throw new Error('The chrome-io managed configuration has changed and cannot be replaced or removed automatically.');
}
let config = originalConfig.replace(block, (match, leading, _trailing, offset, source) => {
  const hasContentBefore = offset > 0;
  const hasContentAfter = offset + match.length < source.length;
  return hasContentBefore && hasContentAfter ? leading : '';
});
if (action === 'install') {
  if (/^\s*\[\s*mcp_servers\s*\.\s*(?:chrome_io|"chrome_io"|'chrome_io')\s*(?:\.|\])/m.test(config) ||
      /^\s*(?:mcp_servers\s*\.\s*)?(?:chrome_io|"chrome_io"|'chrome_io')\s*=/m.test(config)) {
    throw new Error('An existing chrome_io configuration was found. Review it manually before running this command again.');
  }
  const tomlString = value => JSON.stringify(value);
  const managed = [start, '[mcp_servers.chrome_io]', `command = ${tomlString(nodePath)}`,
    `args = [${tomlString(serverPath)}]`, end].join(newline);
  config = config + (config ? newline : '') + managed + newline;
}

let hooksText = existsSync(hooksPath) ? readFileSync(hooksPath, 'utf8') : '{}\n';
const errors = [];
let hooks = parse(hooksText, errors, { allowTrailingComma: true });
if (errors.length || !hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
  throw new Error('Could not read hooks.json.');
}
const format = { insertSpaces: true, tabSize: 2, eol: hooksText.includes('\r\n') ? '\r\n' : '\n' };
const set = (path, value) => {
  hooksText = applyEdits(hooksText, modify(hooksText, path, value, { formattingOptions: format }));
  hooks = parse(hooksText, [], { allowTrailingComma: true });
};
const expected = event => ({ hooks: [{ type: 'mcp_tool', server: 'chrome_io', tool: 'turn_ended', input: {
  hook_event_name: '${hook_event_name}', session_id: event === 'SubagentStop' ? '${agent_id}' : '${session_id}', turn_id: '${turn_id}'
} }] });
for (const event of ['Stop', 'Interrupt', 'SubagentStop']) {
  const entries = hooks.hooks?.[event];
  if (entries !== undefined && !Array.isArray(entries)) throw new Error(`The ${event} hook is not an array.`);
  const wanted = expected(event);
  const indexes = (entries ?? []).flatMap((entry, index) => JSON.stringify(entry) === JSON.stringify(wanted) ? [index] : []);
  if (action === 'install' && indexes.length === 0) {
    if (!hooks.hooks) set(['hooks'], {});
    if (!hooks.hooks[event]) set(['hooks', event], []);
    set(['hooks', event, hooks.hooks[event].length], wanted);
  } else if (action === 'uninstall') {
    for (const index of indexes.reverse()) set(['hooks', event, index], undefined);
    if (indexes.length && hooks.hooks[event].length === 0) set(['hooks', event], undefined);
  }
}
if (config !== originalConfig) writeFileSync(configPath, config, 'utf8');
if (hooksText !== (existsSync(hooksPath) ? readFileSync(hooksPath, 'utf8') : '{}\n')) writeFileSync(hooksPath, hooksText, 'utf8');
