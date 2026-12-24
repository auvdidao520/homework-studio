// The same paper is seen by draft validation, publisher, confirmation preview
// and students: a named tier consists of shared base rows + its own rows.
export const variantKeyValid = key => typeof key==='string'&&key.length>0&&key.length<=128&&key.trim()===key;

function countsFor(keys) {
  const counts=new Map();
  for(const key of keys) counts.set(key,(counts.get(key)??0)+1);
  return counts;
}
export function paperItemCounts(items) {
  const counts=countsFor(items.map(i=>i?.variantKey??'base'));
  const base=counts.get('base')??0;
  const tiers=[...counts].filter(([key])=>key!=='base');
  return tiers.length?tiers.map(([variant,count])=>({variant,count:base+count})):
    [{variant:'base',count:base}];
}

// Historical complete base-only papers remain valid; incomplete shared rows
// are not a stand-alone paper. Use the quotas frozen at draft save, not mutable
// current class settings. Every selectable paper has a full quota-valid size.
export function publishableVariants(items, quotas) {
  if(!Number.isSafeInteger(quotas?.minItems)||!Number.isSafeInteger(quotas?.maxItems)||
    quotas.minItems<1||quotas.maxItems<quotas.minItems) return [];
  const counts=countsFor(items.map(i=>i.variant_key));
  const base=counts.get('base')??0;
  return [...counts].map(([variant,count])=>({variant,count:variant==='base'?count:base+count}))
    .filter(p=>variantKeyValid(p.variant)&&p.count>=quotas.minItems&&p.count<=quotas.maxItems);
}
