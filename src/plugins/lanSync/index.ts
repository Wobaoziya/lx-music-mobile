/**
 * 局域网手机互传同步（修改版新增功能）
 * 两台手机连同一个 WiFi：都打开同步页面（本机自动开启接收服务），
 * 其中一台点「搜索设备」，在同一网段里用 TCP 探测就能找到另一台，
 * 点一下对方即可交换「我的歌单 + 自定义音源」数据，两边合并或覆盖。
 */
import TcpSocket from 'react-native-tcp-socket'
import { Buffer } from '@craftzdog/react-native-buffer'
import { getLocalListData } from '@/plugins/sync/listEvent'
import { getUserApiList, getUserApiScript } from '@/utils/data'
import { saveDataMultiple } from '@/plugins/storage'
import { storageDataPrefix } from '@/config/constant'
import { deduplicationList } from '@/utils'
import { setUserApiList } from '@/core/userApi'

export const LAN_SYNC_PORT = 23333
const PROTOCOL_VERSION = 1
const SYNC_TIMEOUT = 60_000
const MAX_MSG_SIZE = 128 * 1024 * 1024

// 搜索设备：每个地址最多等 250ms，最多同时探测 16 个地址
const PROBE_TIMEOUT = 250
const PROBE_CONCURRENCY = 16

export interface LanSyncUserApi {
  info: LX.UserApi.UserApiInfo
  script: string
}
export interface LanSyncData {
  list: LX.Sync.List.ListData
  userApis: LanSyncUserApi[]
}
export interface LanSyncStats {
  lists: number
  musics: number
  apis: number
}
/** 搜索到的局域网设备 */
export interface LanSyncDevice {
  host: string
}

export type LanSyncServerEvent = 'receiving' | 'done' | 'error'

/** 同步方式：merge=两边合并；overwrite=以发起同步的设备为准，完全覆盖对方 */
export type LanSyncMode = 'merge' | 'overwrite'

// ---------- 数据收集 / 合并 / 应用 ----------

const collectLocalData = async(): Promise<LanSyncData> => {
  let step = 'readLists'
  try {
    const list = await getLocalListData()
    step = 'readApiList'
    const apiInfos = await getUserApiList()
    const userApis: LanSyncUserApi[] = []
    step = 'readApiScripts'
    for (const info of apiInfos) {
      const script = await getUserApiScript(info.id)
      userApis.push({ info, script })
    }
    return { list, userApis }
  } catch (e: any) {
    throw new Error(step + ' failed: ' + (e?.message ?? String(e)))
  }
}

// ---------- 本地音乐过滤 ----------

const isLocalMusic = (music: LX.Music.MusicInfo): boolean => music?.source == 'local'

/** 去掉歌单里的本地音乐条目：本地文件只在各自的手机上有效，不能同步给另一台手机；
 * 试听列表（defaultList）按固定规则永远不参与同步，直接置空 */
const stripLocalMusic = (list: LX.Sync.List.ListData): LX.Sync.List.ListData => {
  return {
    defaultList: [],
    loveList: list.loveList.filter(m => !isLocalMusic(m)),
    userList: list.userList.map(l => ({ ...l, list: l.list.filter(m => !isLocalMusic(m)) })),
  }
}

/** 发出去和收回来的同步数据都先剔掉本地音乐条目（也防旧版本设备把本地音乐带过来） */
const sanitizeSyncData = (data: LanSyncData): LanSyncData => {
  return { list: stripLocalMusic(data.list), userApis: data.userApis }
}

/** 覆盖模式下，把本机（接收方）原有的本地音乐条目接回对方发来的数据里：
 * 我的收藏里的本地音乐放回我的收藏；自建歌单按 ID / 收藏来源 / 名称匹配放回，
 * 对方没有但含本地音乐的歌单保留下来（只带本地音乐条目） */
const reinsertLocalMusics = (data: LanSyncData, local: LX.Sync.List.ListData): LanSyncData => {
  const list = data.list
  list.loveList.push(...local.loveList.filter(isLocalMusic))
  for (const localList of local.userList) {
    const localMusics = localList.list.filter(isLocalMusic)
    if (!localMusics.length) continue
    let target = list.userList.find(l => l.id == localList.id)
    if (!target && localList.source && localList.sourceListId) {
      target = list.userList.find(l => l.source == localList.source && l.sourceListId == localList.sourceListId)
    }
    if (!target) target = list.userList.find(l => l.name == localList.name)
    if (target) {
      target.list.push(...localMusics)
    } else {
      list.userList.push({ ...localList, list: localMusics })
    }
  }
  return data
}

const mergeMusics = (a: LX.Music.MusicInfo[], b: LX.Music.MusicInfo[]): LX.Music.MusicInfo[] => {
  return deduplicationList([...a, ...b])
}

const mergeListData = (local: LX.Sync.List.ListData, remote: LX.Sync.List.ListData): LX.Sync.List.ListData => {
  const userList: LX.List.UserListInfoFull[] = local.userList.map(l => ({ ...l, list: [...l.list] }))
  for (const rl of remote.userList) {
    // 优先按列表ID匹配，其次按收藏的在线歌单来源匹配，最后按名称匹配
    let target = userList.find(l => l.id == rl.id)
    if (!target && rl.source && rl.sourceListId) {
      target = userList.find(l => l.source == rl.source && l.sourceListId == rl.sourceListId)
    }
    if (!target) target = userList.find(l => l.name == rl.name)
    if (target) {
      target.list = mergeMusics(target.list, rl.list)
    } else {
      userList.push({ ...rl, list: [...rl.list] })
    }
  }
  return {
    defaultList: mergeMusics(local.defaultList, remote.defaultList),
    loveList: mergeMusics(local.loveList, remote.loveList),
    userList,
  }
}

const mergeUserApis = (local: LanSyncUserApi[], remote: LanSyncUserApi[]): LanSyncUserApi[] => {
  const result = [...local]
  for (const ra of remote) {
    // 同ID或同名称的音源视为同一个，保留本机版本；本机没有的才添加
    if (result.some(a => a.info.id == ra.info.id || a.info.name == ra.info.name)) continue
    result.push(ra)
  }
  return result
}

export const mergeData = (local: LanSyncData, remote: LanSyncData): LanSyncData => {
  return {
    list: mergeListData(local.list, remote.list),
    userApis: mergeUserApis(local.userApis, remote.userApis),
  }
}

const applyData = async(data: LanSyncData) => {
  // 试听列表永远不参与同步：无论合并还是覆盖，都用本机当前的试听列表
  data.list.defaultList = (await getLocalListData()).defaultList
  await global.list_event.list_data_overwrite(data.list as LX.List.ListActionDataOverwrite, false)
  const infos = data.userApis.map(a => a.info)
  const datas: Array<[string, any]> = [
    [storageDataPrefix.userApi, infos],
    ...data.userApis.map(a => [`${storageDataPrefix.userApi}${a.info.id}`, a.script] as [string, any]),
  ]
  await saveDataMultiple(datas)
  // 刷新数据层缓存并更新界面状态
  await getUserApiList()
  setUserApiList(infos)
}

const countStats = (data: LanSyncData): LanSyncStats => {
  let musics = data.list.defaultList.length + data.list.loveList.length
  for (const l of data.list.userList) musics += l.list.length
  return {
    lists: data.list.userList.length + 2,
    musics,
    apis: data.userApis.length,
  }
}

// ---------- 消息编解码（UTF-8 JSON + 换行符分帧，避免中文被截断） ----------

// 消息以 UTF-8 JSON + 换行符(0x0A)分帧。JSON.stringify 不会输出原始 0x0A 字节，
// 因此接收端按 0x0A 字节切分即可，无需 base64，避免编码库兼容问题。
const encodeMsg = (obj: any): string => {
  return JSON.stringify(obj) + '\n'
}

// 分块写入，避免一次性通过安卓桥接发送过大的数据导致失败
const WRITE_CHUNK_SIZE = 48 * 1024
const writeMsg = (socket: any, obj: any) => {
  let step = 'encode'
  try {
    const buf = Buffer.from(encodeMsg(obj), 'utf8')
    step = 'write'
    for (let i = 0; i < buf.length; i += WRITE_CHUNK_SIZE) {
      socket.write(buf.subarray(i, i + WRITE_CHUNK_SIZE))
    }
  } catch (e: any) {
    throw new Error('send ' + step + ' failed: ' + (e?.message ?? String(e)))
  }
}

const createReceiver = (onMessage: (msg: any) => void) => {
  let buf = Buffer.alloc(0)
  return (chunk: any) => {
    const c = typeof chunk == 'string' ? Buffer.from(chunk, 'utf8') : chunk
    buf = Buffer.concat([buf, c])
    if (buf.length > MAX_MSG_SIZE) {
      buf = Buffer.alloc(0)
      return
    }
    let idx
    while ((idx = buf.indexOf(0x0A)) > -1) {
      const line = buf.subarray(0, idx)
      buf = buf.subarray(idx + 1)
      if (line.length === 0) continue
      try {
        onMessage(JSON.parse(line.toString('utf8')))
      } catch (e) {
        // 忽略无法解析的消息
      }
    }
  }
}

// ---------- 服务端（等待附近设备连接） ----------

let server: ReturnType<typeof TcpSocket.createServer> | null = null

export const stopLanSyncServer = () => {
  if (!server) return
  try {
    server.close()
  } catch (e) {}
  server = null
}

export const isLanSyncServerRunning = (): boolean => server != null

/** 同一时间只处理一次同步，避免两台手机同时互相同步撞车 */
let syncBusy = false

export const isLanSyncBusy = (): boolean => syncBusy

type ServerListener = (event: LanSyncServerEvent, payload?: string) => void
let uiListener: ServerListener | null = null

/** 设置页打开时挂监听来更新界面；关闭页面时传 null 清除（服务保持运行） */
export const setLanSyncServerListener = (listener: ServerListener | null) => {
  uiListener = listener
}

const dispatchEvent: ServerListener = (event, payload) => {
  try {
    uiListener?.(event, payload)
  } catch (e) {}
}

/** 打开 App 就启动接收服务（只启动一次）；已运行则直接返回 */
export const ensureLanSyncServer = (): Promise<void> => {
  if (server) return Promise.resolve()
  return startLanSyncServer()
}

export const startLanSyncServer = (): Promise<void> => new Promise((resolve, reject) => {
  stopLanSyncServer()
  let listenResolved = false
  const s = TcpSocket.createServer((socket: any) => {
    let handled = false
    const timer = setTimeout(() => {
      try { socket.destroy() } catch (e) {}
    }, SYNC_TIMEOUT)
    socket.on('close', () => clearTimeout(timer))
    socket.on('error', () => clearTimeout(timer))
    const receive = createReceiver((msg: any) => {
      if (msg?.t == 'ping') {
        // 附近有设备在搜索，回应一声，让它知道本机可以同步
        try { writeMsg(socket, { t: 'pong', v: PROTOCOL_VERSION }) } catch (e) {}
        return
      }
      if (handled) return
      handled = true
      if (syncBusy) {
        // 本机正在同步中，告诉对方稍后再试
        try {
          writeMsg(socket, { t: 'result', ok: false, error: 'busy' })
        } catch (e) {}
        return
      }
      syncBusy = true
      void (async() => {
        try {
          if (msg?.t != 'sync' || msg.v != PROTOCOL_VERSION) throw new Error('protocol')
          dispatchEvent('receiving')
          const mode: LanSyncMode = msg.mode == 'overwrite' ? 'overwrite' : 'merge'
          // 覆盖/合并都要先拿到本机数据，用于保留本机的本地音乐条目
          const local = await collectLocalData()
          let resultData: LanSyncData
          if (mode == 'overwrite') {
            // 以发起方数据为准覆盖本机，但本机的本地音乐条目保留并接回去
            resultData = reinsertLocalMusics(sanitizeSyncData(msg.data), local.list)
          } else {
            // 本机数据保留自己的本地音乐条目，只合并对方发来的在线歌曲/音源
            resultData = mergeData(local, sanitizeSyncData(msg.data))
          }
          await applyData(resultData)
          // 回传时剔掉本机的本地音乐条目，避免对方把本机的本地音乐收走
          writeMsg(socket, { t: 'result', ok: true, v: PROTOCOL_VERSION, data: sanitizeSyncData(resultData) })
          dispatchEvent('done', JSON.stringify(countStats(resultData)))
        } catch (e: any) {
          const errMsg = 'server: ' + (e?.message ?? String(e))
          try {
            writeMsg(socket, { t: 'result', ok: false, error: errMsg })
          } catch (e2) {}
          dispatchEvent('error', errMsg)
        } finally {
          syncBusy = false
        }
      })()
    })
    socket.on('data', receive)
  })
  s.on('error', (err: any) => {
    if (!listenResolved) {
      listenResolved = true
      server = null
      reject(new Error(err?.message ?? 'listen failed'))
    }
  })
  s.listen({ port: LAN_SYNC_PORT, host: '0.0.0.0', reuseAddress: true }, () => {
    listenResolved = true
    server = s
    resolve()
  })
})

// ---------- 客户端（连接另一台手机并同步） ----------

export const syncFromLanHost = (host: string, mode: LanSyncMode = 'merge'): Promise<LanSyncStats> => new Promise((resolve, reject) => {
  if (syncBusy) {
    reject(new Error('busy'))
    return
  }
  syncBusy = true
  let finished = false
  let socket: any = null
  let localData: LanSyncData | null = null
  const fail = (msg: string) => {
    if (finished) return
    finished = true
    syncBusy = false
    clearTimeout(timer)
    try { socket?.destroy() } catch (e) {}
    reject(new Error(msg))
  }
  const timer = setTimeout(() => fail('timeout'), SYNC_TIMEOUT)
  socket = TcpSocket.createConnection({ host, port: LAN_SYNC_PORT, connectTimeout: 10_000 } as any, () => {})
  socket.on('connect', () => {
    void collectLocalData().then(local => {
      if (finished) return
      localData = local
      // 发出去的数据先剔掉本机的本地音乐条目
      writeMsg(socket, { t: 'sync', v: PROTOCOL_VERSION, mode, data: sanitizeSyncData(local) })
    }).catch((e: any) => fail('local: ' + (e?.message ?? String(e))))
  })
  const receive = createReceiver((msg: any) => {
    if (finished) return
    if (msg?.t != 'result') return
    if (!msg.ok) {
      fail(msg.error ?? 'failed')
      return
    }
    let applyPromise: Promise<void>
    let finalData: LanSyncData
    if (mode == 'overwrite') {
      // 覆盖模式下对方返回的就是本机数据，无需再次应用
      finalData = msg.data
      applyPromise = Promise.resolve()
    } else {
      // 合并结果不含对方的本地音乐；再跟本机数据合并，保留本机自己的本地音乐条目
      const remote = sanitizeSyncData(msg.data)
      finalData = localData ? mergeData(localData, remote) : remote
      applyPromise = applyData(finalData)
    }
    void applyPromise.then(() => {
      if (finished) return
      finished = true
      syncBusy = false
      clearTimeout(timer)
      const stats = countStats(finalData)
      try { socket.destroy() } catch (e) {}
      resolve(stats)
    }).catch((e: any) => fail(e?.message ?? 'apply failed'))
  })
  socket.on('data', receive)
  socket.on('error', () => fail('connect'))
  socket.on('close', () => {
    if (!finished) fail('closed')
  })
})

// ---------- 搜索局域网内的设备 ----------

const probeHost = (host: string): Promise<LanSyncDevice | null> => new Promise(resolve => {
  let done = false
  let socket: any = null
  const finish = (device: LanSyncDevice | null) => {
    if (done) return
    done = true
    clearTimeout(timer)
    try { socket?.destroy() } catch (e) {}
    resolve(device)
  }
  // 原生 connect 超时设 PROBE_TIMEOUT；这里再加一层保险
  const timer = setTimeout(() => finish(null), PROBE_TIMEOUT + 400)
  try {
    socket = TcpSocket.createConnection({ host, port: LAN_SYNC_PORT, connectTimeout: PROBE_TIMEOUT } as any, () => {})
  } catch (e) {
    finish(null)
    return
  }
  socket.on('connect', () => {
    try { writeMsg(socket, { t: 'ping', v: PROTOCOL_VERSION }) } catch (e) {}
  })
  socket.on('data', createReceiver((msg: any) => {
    if (msg?.t == 'pong') finish({ host })
  }))
  socket.on('error', () => finish(null))
  socket.on('close', () => finish(null))
})

/** 扫描本机所在网段（192.168.x.1 ~ 254），找出手机关联的同步服务 */
export const discoverLanDevices = async(myIp: string): Promise<LanSyncDevice[]> => {
  const parts = myIp.split('.')
  if (parts.length != 4 || parts.some(p => !/^\d{1,3}$/.test(p)) || myIp == '0.0.0.0') throw new Error('no wifi')
  const prefix = `${parts[0]}.${parts[1]}.${parts[2]}.`
  const hosts: string[] = []
  for (let i = 1; i <= 254; i++) {
    const host = prefix + i
    if (host != myIp) hosts.push(host)
  }
  const found: LanSyncDevice[] = []
  let index = 0
  const worker = async() => {
    while (index < hosts.length) {
      const host = hosts[index++]
      const device = await probeHost(host)
      if (device && !found.some(d => d.host == device.host)) found.push(device)
    }
  }
  await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, () => worker()))
  found.sort((a, b) => Number(a.host.split('.')[3]) - Number(b.host.split('.')[3]))
  return found
}