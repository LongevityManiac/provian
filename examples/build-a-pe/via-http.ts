// Read public metadata only. Never send a token or follow a redirect.
async function readPublic(path: '/v1/schema/pe' | '/v1/present/floor') {
  const response = await fetch('https://api.provian.ai' + path, {
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`GET ${path} returned HTTP ${response.status}`);
  return response.json();
}

async function main(): Promise<void> {
  // 1) The versioned PE schema — the single source for building a PE.
  const schema = await readPublic('/v1/schema/pe');
  console.log(`[schema] version=${schema.schema_version} pricing_template=${schema.pricing_template_sha256}`);
  console.log(`[schema] witness classes: ${schema.witness_classes.map((c: { class: string; base_bps: number }) => `${c.class}=${c.base_bps}`).join(', ')}`);
  console.log(`[schema] hardware schemes: ${schema.hardware.schemes.map((s: { scheme: string }) => s.scheme).join(', ')}`);
  console.log(`[schema] predicate ops: ${schema.presentation.predicate_grammar.ops.join('|')} + ${schema.presentation.predicate_grammar.set_op}`);

  // 2) The per-tier burn floor — what a presenter must burn before /present.
  const floor = await readPublic('/v1/present/floor');
  console.log(`[floor] reputation=${floor.floors.reputation.floor_pvt} PVT  pe_fact=${floor.floors.pe_fact.floor_pvt} PVT`);

  // 3) The device batch (wire format from the schema's `meter` section). A registered device
  //    keeps each PE and sends their act records once a day: identity + pe_hash (over the
  //    complete PE) + pricing inputs, never free text. The relay assigns each act's
  //    disposition and record points in the batch receipt.
  for (const t of schema.meter.batch.transport as { path: string; auth: string; binding: string }[]) {
    console.log(`[batch] ${t.path} — auth: ${t.auth}; binding: ${t.binding}`);
  }
  console.log(`[batch] fields: ${schema.meter.batch.fields.join(', ')} (max ${schema.meter.batch.max_acts} acts)`);
  console.log(`[batch] act record keys: ${schema.meter.act_record.keys.join(', ')}`);
  console.log(`[batch] receipt (relay-assigned): ${schema.meter.receipt.act_fields.map((f: { name: string }) => f.name).join(', ')}`);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
