/**
 * 局域网互传：持久化设置 + 打开 App 自动同步
 * - 「以本机为准覆盖对方」「自动同步」两个开关状态都存到本地，重启不丢
 * - 打开 App 就启动接收服务（不打开设置页也能被搜到）
 * - 开启自动同步后：每天（按自然日，过零点算）第一次打开 App 并连上 WiFi 时，
 *   自动搜索局域网内设备并依次同步；成功才记时间，失败/没搜到不记，全程无提示
 */
import { getData, saveData } from '@/plugins/storage'
import { storageDataPrefix } from '@/config/constant'
import { getWIFIIPV4Address } from '@/utils/nativeModules/utils'
import { log } from '@/utils/log'
import {
  discoverLanDevices,
  ensureLanSyncServer,
  syncFromLanHost,
  type LanSyncMode,
} from './index'

const ipRxp = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/

// ---------- 持久化设置 ----------

export const getLanSyncOverwrite = async(): Promise<boolean> => {
  return (await getData<boolean>(storageDataPrefix.lanSyncOverwrite)) ?? false
}

export const setLanSyncOverwrite = async(value: boolean) => {
  await saveData(storageDataPrefix.lanSyncOverwrite, value)
}

export const getLanSyncAutoEnabled = async(): Promise<boolean> => {
  return (await getData<boolean>(storageDataPrefix.lanSyncAutoSync)) ?? false
}

export const setLanSyncAutoEnabled = async(value: boolean) => {
  await saveData(storageDataPrefix.lanSyncAutoSync, value)
}

/** 自然日字符串（本地时区），用于“按天”判断 */
const todayStr = (): string => {
  const d = new Date()
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

// ---------- 自动同步 ----------

let autoRunning = false

const tryAutoSync = async() => {
  if (autoRunning) return
  autoRunning = true
  try {
    if (!await getLanSyncAutoEnabled()) return
    // 今天已经成功自动同步过就不再同步（按自然日，过零点重新算）
    const lastDate = await getData<string>(storageDataPrefix.lanSyncLastAutoDate)
    if (lastDate == todayStr()) return
    const mode: LanSyncMode = (await getLanSyncOverwrite()) ? 'overwrite' : 'merge'
    // 等连上 WiFi：打开 App 时可能还没连上，每 3 秒查一次，最多等约 60 秒
    let ip = ''
    for (let i = 0; i < 20; i++) {
      try {
        ip = (await getWIFIIPV4Address()) ?? ''
      } catch (e) {
        ip = ''
      }
      if (ip && ip != '0.0.0.0' && ipRxp.test(ip)) break
      await new Promise(resolve => setTimeout(resolve, 3000))
    }
    if (!ip || ip == '0.0.0.0' || !ipRxp.test(ip)) return
    const devices = await discoverLanDevices(ip)
    if (!devices.length) return
    // 搜到几台就全部依次同步；只要有一台成功就算今天已同步
    let succeeded = false
    for (const device of devices) {
      try {
        await syncFromLanHost(device.host, mode)
        succeeded = true
      } catch (e: any) {
        log.warn(`lan auto sync to ${device.host} failed: ${e?.message ?? String(e)}`)
      }
    }
    if (succeeded) await saveData(storageDataPrefix.lanSyncLastAutoDate, todayStr())
  } catch (e: any) {
    log.warn('lan auto sync failed: ' + (e?.message ?? String(e)))
  } finally {
    autoRunning = false
  }
}

/** App 初始化时调用：启动接收服务 + 按需自动同步（全程静默） */
export const initLanSync = () => {
  ensureLanSyncServer().catch((e: any) => {
    log.warn('lan sync server start failed: ' + (e?.message ?? String(e)))
  })
  void tryAutoSync()
}
