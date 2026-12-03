export function choiceKey(choice) {
  return choice ? JSON.stringify([choice.provider, choice.route, choice.model]) : '';
}

export function bindingOptions(config, catalog = {}) {
  const choices = [];
  const add = (choice, label) => {
    if (choice.model && !choices.some(([key]) => key === choiceKey(choice))) choices.push([choiceKey(choice), label, choice]);
  };
  const qoder = new Set([config.qoderModel, ...(catalog.qoder ?? []), ...Object.values(config.roleBindings ?? {}).filter(choice => choice?.provider === 'qoder').map(choice => choice.model)]);
  for (const model of qoder) add({ provider: 'qoder', route: 'official', model }, 'Qoder CLI · ' + model);
  for (const route of ['official', 'relay']) {
    const settings = config.routes?.[route] ?? {};
    for (const model of new Set([settings.model, ...Object.keys(settings.modelPrices ?? {})])) {
      add({ provider: 'deepseek', route, model }, (route === 'official' ? 'DeepSeek 官方' : 'DeepSeek 中转') + ' · ' + model);
    }
  }
  for (const record of config.connections ?? []) add({ provider: 'api', route: record.id, model: record.model }, record.name + ' · ' + record.model);
  return choices;
}

export function updateQoderDefaults(config, values) {
  Object.assign(config, values);
  // 默认值供未绑定的请求使用，显式任务绑定始终保留。
}
