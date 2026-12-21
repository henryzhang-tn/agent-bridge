// Integration test for the built Flutter client, using an isolated Chrome
// profile, a loopback-only server, a pinned ephemeral cert and synthetic data.
import { createRequire } from 'node:module';
import { createHash, X509Certificate } from 'node:crypto';
import { connect } from 'node:tls';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fixture } from './panel-example.mjs';
import { createPanel } from '../../plugins/agent-bridge/scripts/panel-server.mjs';
const { chromium }=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out=process.env.PANEL_SCREENSHOTS;
const demo=fixture(null,true);
demo.add('hybrid');demo.add('standard');
const panel=createPanel(demo.project,{demo:true,host:'127.0.0.1'});
let browser;
try {
  const hub=await panel.call('hubStart');
  assert.equal(hub.host,'127.0.0.1');
  const tls=connect({host:hub.host,port:hub.port,rejectUnauthorized:false});
  await once(tls,'secureConnect');
  const cert=new X509Certificate(tls.getPeerCertificate().raw);
  tls.end();
  assert.equal(cert.fingerprint256,hub.fingerprint);
  const key=createHash('sha256').update(cert.publicKey.export({format:'der',type:'spki'})).digest('base64');
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--ignore-certificate-errors-spki-list='+key]});
  const context=await browser.newContext({isMobile:true,hasTouch:true,viewport:{width:390,height:844},deviceScaleFactor:2,locale:'zh-CN'});
  const outside=[],errors=[];
  await context.route('**/*',r=>{
    if (new URL(r.request().url()).origin===hub.url) return r.continue();
    outside.push(new URL(r.request().url()).origin);
    return r.abort();
  });
  const page=await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror',e=>errors.push(e.message.slice(0,220)));
  page.on('console',msg=>{if(msg.text().includes('Null check operator'))errors.push('Flutter null check failure');});
  page.on('console',msg=>{if(['warning','error'].includes(msg.type()))console.error(msg.type(),msg.text().slice(0,230))});
  page.on('response',r=>{
    if (r.status()>=400 && r.status()!==401) errors.push([r.status(),new URL(r.url()).pathname]);
  });
  const capture=async name=>{
    await delay(500);
    if(out)await page.screenshot({path:path.join(out,name+'.png'),scale:'css'});
  };
  const inspect=async()=>console.log((await page.locator('body').ariaSnapshot()).slice(0,1000));
  await page.goto(hub.url);
  await page.locator('flt-semantics-placeholder').waitFor({state:'attached',timeout:25000});
  await page.locator('flt-semantics-placeholder').evaluate(el=>el.click());
  await delay(1000);
  await capture('mobile-pair');
  await inspect();
  const password=page.locator('input[type=password]');
  await password.fill(hub.code);
  await page.getByRole('button',{name:'配对并打开会话'}).click();
  await page.getByText('移动端会话同步',{exact:false}).first().waitFor();
  await capture('mobile-inbox');
  await inspect();
  await page.getByText('移动端会话同步',{exact:false}).first().click();
  const button=name=>page.getByRole('button',{name});
  await button(/协作.*Codex → Z Code/).click();
  await button(/协作.*Z Code → Codex/).click();
  await capture('mobile-chat');
  await button('会话详情').click();
  await button(/断线恢复验证/).click();
  await capture('mobile-progress');
  await button('关闭详情').click();
  await button('返回列表').click();
  await button(/接口字段核对/).click();
  const field=page.getByRole('textbox',{name:/输入消息/});
  await field.click();
  // Flutter creates its platform text input on the next frame. Wait for
  // focus before emulating an IME commit, especially on slower first loads.
  const editor=page.locator('textarea:focus');
  await editor.waitFor({state:'attached'});
  // The semantics element may briefly own focus before the editing client
  // takes over. Commit only once the multiline editor has a stable focus.
  await editor.evaluate(async el=>{
    for(let frame=0;frame<3;frame++) await new Promise(requestAnimationFrame);
    if (el!==document.activeElement) throw Error('Draft focus changed');
  });
  await editor.fill('手机续聊验证');
  await page.getByText('6/1600',{exact:false}).first().waitFor();
  await capture('mobile-draft');
  await inspect();
  await button('发送消息').click();
  await button('确认发送').waitFor();
  assert.ok(!JSON.stringify(await panel.call('inbox')).includes('手机续聊验证'));
  await button('确认发送').click();
  await delay(1800);
  await inspect();
  await page.getByRole('group',{name:/已收到「手机续聊验证」/}).first().waitFor();
  await capture('mobile-send');
  assert.ok(JSON.stringify(await panel.call('inbox')).includes('已收到「手机续聊验证」'));
  await button('返回列表').click();
  await page.getByRole('tab',{name:'用量与效率'}).click();
  await page.mouse.move(1,1);
  await delay(600);
  await capture('mobile-usage');
  await page.mouse.move(245,529);
  await page.mouse.wheel(0,800);
  await capture('mobile-compare');
  await page.getByRole('tab',{name:'聊天'}).click();
  await button(/工作区隔离检查/).click();
  await capture('mobile-code');
  await button('返回列表').click();
  await context.setOffline(true);
  await delay(2200);
  await panel.call('createChat',{title:'恢复同步验证',bots:['sample-0'],hybrid:false,confirmed:true});
  await context.setOffline(false);
  await button(/恢复同步验证/).waitFor();
  const [device]=(await panel.call('hubStatus')).devices;
  await panel.call('hubRevoke',{id:device.id});
  await button('配对并打开会话').waitFor();
  await inspect();
  console.log('off-origin requests',outside);
  assert.deepEqual(outside,[]);
  assert.deepEqual(errors,[]);
} finally {
  await browser?.close();
  await panel.close();
  fs.rmSync(demo.project,{recursive:true,force:true});
}
