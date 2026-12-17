/**
 * react-native-tcp-socket 的 Android 端默认只有 2 个线程干活，局域网扫描时要同时连
 * 200 多个 IP，2 个线程根本来不及。这里把线程池从 2 调到 16（npm install 后自动执行）。
 */
const fs = require('fs')
const path = require('path')

const file = path.join(
  __dirname,
  '..',
  'node_modules',
  'react-native-tcp-socket',
  'android',
  'src',
  'main',
  'java',
  'com',
  'asterinet',
  'react',
  'tcpsocket',
  'TcpSocketModule.java'
)

try {
  let s = fs.readFileSync(file, 'utf8')
  if (s.includes('N_THREADS = 2;')) {
    s = s.replace('N_THREADS = 2;', 'N_THREADS = 16;')
    fs.writeFileSync(file, s)
    console.log('[patch-tcp-socket] N_THREADS 2 -> 16')
  }
} catch (e) {
  // 没装依赖时忽略
}
