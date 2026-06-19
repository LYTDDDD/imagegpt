// 批量生成婚纱照脚本 v13
// 使用原图 + /v1/images/edits + images 格式
// HTTP/2 + PING 保活解决代理超时
// 用法: node generate_wedding.cjs

const http = require('http');
const http2 = require('http2');
const fs = require('fs');
const path = require('path');
const tls = require('tls');

// ========== 配置 ==========
// API Key 通过环境变量传入: set API_KEY=sk-...
const API_KEY = process.env.API_KEY || '';
const API_HOST = 'api.web3tok3ns.com';
const API_PORT = 443;
const PROXY_HOST = '127.0.0.1';
const PROXY_PORT = 7890;

const SOURCE_DIR = 'C:\\Users\\L\\Desktop\\海马体\\原图';
const STYLE_IMAGE = 'C:\\Users\\L\\Desktop\\海马体\\测试照片\\下一轮\\ChatGPT Image 2026年6月9日 09_41_40.png';
const OUTPUT_DIR = 'C:\\Users\\L\\Desktop\\海马体\\生成婚纱照';

// ========== HTTP CONNECT 隧道 ==========
function createTunnel() {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: PROXY_HOST, port: PROXY_PORT,
      method: 'CONNECT', path: `${API_HOST}:${API_PORT}`,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { reject(new Error(`CONNECT ${res.statusCode}`)); socket.destroy(); return; }
      resolve(socket);
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('CONNECT timeout')); });
    req.end();
  });
}

// ========== API 调用 (HTTP/2 + PING 保活) ==========
async function callImageAPI(srcB64, styleB64) {
  const tunnelSocket = await createTunnel();
  console.log('  隧道已建立');

  return new Promise((resolve, reject) => {
    const tlsSock = tls.connect({
      socket: tunnelSocket, servername: API_HOST,
      rejectUnauthorized: false, ALPNProtocols: ['h2'],
    });

    const session = http2.connect(`https://${API_HOST}`, { createConnection: () => tlsSock });

    const pingInterval = setInterval(() => {
      session.ping((err) => { if (err) console.log('  PING 失败:', err.message); });
    }, 10000);

    session.on('error', (err) => { clearInterval(pingInterval); reject(err); tunnelSocket.destroy(); });

    const startTime = Date.now();

    const req = session.request({
      ':method': 'POST', ':path': '/v1/images/edits',
      'content-type': 'application/json',
      'authorization': `Bearer ${API_KEY}`,
      'accept': 'application/json',
      'user-agent': 'node-fetch',
    });

    const body = JSON.stringify({
      model: 'gpt-image-2',
      prompt: 'Image 1 is a couple photo with two people. Keep BOTH people from image 1 - their faces, poses, body positions and the couple composition. Apply the wedding makeup, hairstyle, dress, background and lighting style from image 2 to BOTH people. Generate a professional wedding photograph with both people.',
      size: '1024x1536',
      quality: 'high',
      response_format: 'b64_json',
      images: [{ image_url: srcB64 }, { image_url: styleB64 }],
    });

    req.write(body);
    req.end();
    console.log('  H2 请求已发送，PING 保活已启动...');

    const chunks = [];
    req.on('response', (headers) => { console.log(`  H2 响应: ${headers[':status']}, ${((Date.now() - startTime) / 1000).toFixed(1)}s`); });
    req.on('data', (chunk) => { chunks.push(chunk); });
    req.on('end', () => {
      clearInterval(pingInterval);
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      const data = Buffer.concat(chunks);
      console.log(`  完成! 数据: ${data.length} bytes, 耗时: ${elapsed}s`);
      try {
        const json = JSON.parse(data.toString());
        resolve({ statusCode: json.error ? 400 : 200, body: json });
      } catch (e) { reject(new Error(`JSON parse error: ${data.slice(0, 300).toString()}`)); }
      session.close(); tunnelSocket.destroy();
    });
    req.on('error', (err) => {
      clearInterval(pingInterval);
      console.error(`  请求错误: ${err.message}, ${((Date.now() - startTime) / 1000).toFixed(1)}s`);
      reject(err); session.close(); tunnelSocket.destroy();
    });
    setTimeout(() => { clearInterval(pingInterval); req.destroy(); session.close(); tunnelSocket.destroy(); reject(new Error('Timeout 300s')); }, 300000);
  });
}

// ========== 带重试的生成 ==========
async function generateWithRetry(srcB64, styleB64, maxRetries = 5) {
  for (let retry = 0; retry < maxRetries; retry++) {
    if (retry > 0) {
      const waitSec = 90 + retry * 30;
      console.log(`  重试 ${retry}/${maxRetries}，等待 ${waitSec} 秒...`);
      await new Promise(r => setTimeout(r, waitSec * 1000));
    }
    try {
      const result = await callImageAPI(srcB64, styleB64);
      if (result.body?.data?.[0]?.b64_json) return result.body;
      if (result.body?.error) {
        console.error(`  ✗ API 错误: ${JSON.stringify(result.body.error).slice(0, 500)}`);
        if (result.body.error.type === 'rate_limit_error') continue;
        if (result.body.error.code === 'content_policy_violation') { console.log('  图片未被识别，重试...'); continue; }
      }
      return result.body;
    } catch (err) { console.error(`  ✗ 网络错误: ${err.message}`); }
  }
  return null;
}

// ========== 主流程 ==========
async function main() {
  if (!fs.existsSync(OUTPUT_DIR)) { fs.mkdirSync(OUTPUT_DIR, { recursive: true }); }

  console.log('读取参考妆造图...');
  const styleBuf = fs.readFileSync(STYLE_IMAGE);
  const styleB64 = 'data:image/png;base64,' + styleBuf.toString('base64');
  console.log(`  参考图: ${(styleBuf.length / 1024).toFixed(0)} KB`);

  const sourceFiles = fs.readdirSync(SOURCE_DIR)
    .filter(f => /\.(jpg|jpeg|png|webp)$/i.test(f))
    .filter(f => !f.startsWith('ChatGPT'))
    .sort();
  console.log(`\n找到 ${sourceFiles.length} 张合照\n`);

  let successCount = 0;

  for (let i = 0; i < sourceFiles.length; i++) {
    const srcFile = sourceFiles[i];
    const srcPath = path.join(SOURCE_DIR, srcFile);
    const outName = `婚纱照_${String(i + 1).padStart(2, '0')}_${path.parse(srcFile).name}.png`;
    const outPath = path.join(OUTPUT_DIR, outName);

    console.log(`[${i + 1}/${sourceFiles.length}] ${srcFile}`);

    const srcBuf = fs.readFileSync(srcPath);
    const srcB64 = 'data:image/jpeg;base64,' + srcBuf.toString('base64');
    console.log(`  合照: ${(srcBuf.length / 1024).toFixed(0)} KB`);

    const result = await generateWithRetry(srcB64, styleB64);

    if (result && result.data && result.data[0] && result.data[0].b64_json) {
      const imgBuf = Buffer.from(result.data[0].b64_json, 'base64');
      fs.writeFileSync(outPath, imgBuf);
      console.log(`  ✓ 保存: ${outName} (${(imgBuf.length / 1024).toFixed(0)} KB)`);
      successCount++;
    } else {
      console.error(`  ✗ 最终失败: ${srcFile}`);
    }

    if (i < sourceFiles.length - 1) {
      console.log('  等待 90 秒...\n');
      await new Promise(r => setTimeout(r, 90000));
    }
  }

  console.log(`\n========== 完成 ==========`);
  console.log(`输出目录: ${OUTPUT_DIR}`);
  console.log(`成功: ${successCount}/${sourceFiles.length}`);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
