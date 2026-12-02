import {test} from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const checker=fileURLToPath(new URL('./check-mcp-typecheck.mjs',import.meta.url));
const modules=fs.realpathSync(fileURLToPath(new URL('../provian-mcp/node_modules',import.meta.url)));
test('a pushed MCP test-source error fails, though the build config excludes tests and the working copy is fixed',()=>{
 const fixture=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-gate-control-'));
 try{
  const git=args=>execFileSync('git',args,{cwd:fixture,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git(['init','-q']);git(['config','user.email','fixture@example.invalid']);git(['config','user.name','Gate fixture']);
  const mcp=path.join(fixture,'provian-mcp');fs.mkdirSync(path.join(mcp,'src'),{recursive:true});
  fs.symlinkSync(modules,path.join(mcp,'node_modules'),'dir');
  fs.writeFileSync(path.join(fixture,'.gitignore'),'node_modules\n');
  // The build config excludes tests, as the real one does.
  fs.writeFileSync(path.join(mcp,'tsconfig.json'),JSON.stringify({compilerOptions:{strict:true,skipLibCheck:true,types:[],target:'ES2020',rootDir:'./src'},include:['src/**/*'],exclude:['**/*.test.ts']}));
  fs.writeFileSync(path.join(mcp,'src/tsconfig.json'),JSON.stringify({extends:'../tsconfig.json',compilerOptions:{noEmit:true,rootDir:'../..'},include:['./**/*'],exclude:[]}));
  fs.writeFileSync(path.join(mcp,'src/index.ts'),'export const ok: number = 1;\n');
  const source=path.join(mcp,'src/control.test.ts');fs.writeFileSync(source,'const testOnly: number = "wrong";\n');
  git(['add','.']);git(['commit','-qm','Test-source violation']);const bad=git(['rev-parse','HEAD']);
  const tsc=path.join(modules,'typescript/bin/tsc');
  // RED for the old check: the build config alone is blind to the test error.
  assert.equal(spawnSync(process.execPath,[tsc,'--noEmit','-p','tsconfig.json'],{cwd:mcp}).status,0,'build config passes a test-only error');
  fs.writeFileSync(source,'const testOnly: number = 7;\n');
  const run=rev=>spawnSync(process.execPath,[checker,...(rev?['--rev',rev]:[])],{cwd:fixture,encoding:'utf8'});
  assert.equal(run().status,0,'fixed working copy is green');
  const rejected=run(bad);assert.notEqual(rejected.status,0);assert.match(rejected.stdout,/TS2322/);
  git(['add','.']);git(['commit','-qm','Fix fixture']);assert.equal(run(git(['rev-parse','HEAD'])).status,0);
 }finally{fs.rmSync(fixture,{recursive:true,force:true});}
});
