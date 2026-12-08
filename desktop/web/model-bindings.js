export function choiceKey(choice) {
  return choice ? JSON.stringify([choice.provider, choice.route, choice.model]) : '';
}

export function providerKey(choice) {
  return choice ? `${choice.provider}:${choice.route}` : '';
}

export function providerOptions(config) {
  return [
    ['qoder:official', 'Qoder CLI'],
    ['deepseek:official', 'DeepSeek 官方'],
    ['deepseek:relay', 'DeepSeek 中转'],
    ...(config.workbuddy?.enabled ? [['workbuddy:cn', 'WorkBuddy 国内版'], ['workbuddy:global', 'WorkBuddy 国际版']] : []),
    ...(config.connections ?? []).map(record => ['api:' + record.id, record.name])
  ];
}

export function bindingOptions(config, catalog = {}) {
  const choices = [];
  const add = (choice, label) => {
    if (choice.model && !choices.some(([key]) => key === choiceKey(choice))) choices.push([choiceKey(choice), label, choice]);
  };
  const qoder = new Set([config.qoderModel, ...(catalog.qoder ?? []), ...Object.values(config.roleBindings ?? {}).filter(choice => choice?.provider === 'qoder').map(choice => choice.model)]);
  for (const model of qoder) {
    const detail = (catalog.qoderDetails ?? []).find(item => item.name === model || item.id === model);
    const factor = typeof detail?.creditMultiplier === 'number' ? ` · x${detail.creditMultiplier} 参考倍率` : '';
    add({ provider: 'qoder', route: 'official', model }, 'Qoder CLI · ' + model + factor);
  }
  for (const route of ['official', 'relay']) {
    const settings = config.routes?.[route] ?? {};
    for (const model of new Set([settings.model, ...(catalog[route] ?? []), ...Object.keys(settings.modelPrices ?? {})])) {
      add({ provider: 'deepseek', route, model }, (route === 'official' ? 'DeepSeek 官方' : 'DeepSeek 中转') + ' · ' + model);
    }
  }
  for (const record of config.connections ?? []) {
    for (const model of new Set([record.model, ...(record.models ?? []), ...Object.keys(record.modelPrices ?? {})])) add({ provider: 'api', route: record.id, model }, record.name + ' · ' + model);
  }
  if (config.workbuddy?.enabled) for (const region of ['cn', 'global']) {
    for (const model of catalog.workbuddy?.[region] ?? []) {
      add({provider:'workbuddy',route:region,model:model.id}, (region === 'cn' ? 'WorkBuddy 国内版' : 'WorkBuddy 国际版') + ' · ' + model.name + (model.creditMultiplier == null ? '' : ' · x' + model.creditMultiplier + ' 参考倍率'));
    }
  }
  return choices;
}

export function updateQoderDefaults(config, values) {
  Object.assign(config, values);
  // 默认值供未绑定的请求使用，显式任务绑定始终保留。
}
