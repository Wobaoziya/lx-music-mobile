import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { View } from 'react-native'

import Section from '../../components/Section'
import Button from '../../components/Button'
import CheckBoxItem from '../../components/CheckBoxItem'
import Text from '@/components/common/Text'
import { useI18n } from '@/lang'
import { useTheme } from '@/store/theme/hook'
import { confirmDialog, createStyle, toast } from '@/utils/tools'
import { getWIFIIPV4Address } from '@/utils/nativeModules/utils'
import {
  discoverLanDevices,
  startLanSyncServer,
  stopLanSyncServer,
  syncFromLanHost,
  type LanSyncDevice,
  type LanSyncStats,
} from '@/plugins/lanSync'

const ipRxp = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/

export default memo(() => {
  const t = useI18n()
  const theme = useTheme()
  const [myIp, setMyIp] = useState('')
  const [serverOn, setServerOn] = useState(false)
  const [hostStatus, setHostStatus] = useState('')
  const [scanning, setScanning] = useState(false)
  const [devices, setDevices] = useState<LanSyncDevice[]>([])
  const [overwriteMode, setOverwriteMode] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const isUnmountedRef = useRef(false)
  const tRef = useRef(t)
  tRef.current = t

  const showStats = useCallback((stats: LanSyncStats) => {
    toast(tRef.current('setting_lan_sync_success', { lists: stats.lists, musics: stats.musics, apis: stats.apis }), 'long')
  }, [])

  // 打开本页面就自动开启本机接收服务，这样另一台手机搜索时能直接找到本机
  const startServer = useCallback(() => {
    return startLanSyncServer((event, payload) => {
      if (isUnmountedRef.current) return
      switch (event) {
        case 'receiving':
          setHostStatus(tRef.current('setting_lan_sync_receiving'))
          break
        case 'done':
          setHostStatus(tRef.current('setting_lan_sync_host_done'))
          try {
            showStats(JSON.parse(payload ?? '{}') as LanSyncStats)
          } catch (e) {}
          break
        case 'error':
          setHostStatus('')
          toast(tRef.current('setting_lan_sync_host_error', { message: payload ?? '' }), 'long')
          break
      }
    }).then(() => {
      if (isUnmountedRef.current) {
        stopLanSyncServer()
        return
      }
      setServerOn(true)
      setHostStatus(tRef.current('setting_lan_sync_ready'))
    }).catch((err: Error) => {
      if (isUnmountedRef.current) return
      setServerOn(false)
      setHostStatus('')
      toast(tRef.current('setting_lan_sync_server_error', { message: err?.message ?? String(err) }), 'long')
    })
  }, [showStats])

  useEffect(() => {
    isUnmountedRef.current = false
    void startServer()
    void getWIFIIPV4Address().then(ip => {
      if (!isUnmountedRef.current) setMyIp(ip ?? '')
    }).catch(() => {})
    return () => {
      isUnmountedRef.current = true
      stopLanSyncServer()
    }
  }, [startServer])

  const handleScan = useCallback(async() => {
    if (scanning || syncing) return
    let ip = myIp
    if (!ip || ip == '0.0.0.0' || !ipRxp.test(ip)) {
      try {
        ip = (await getWIFIIPV4Address()) ?? ''
      } catch (e) {
        ip = ''
      }
      if (isUnmountedRef.current) return
      setMyIp(ip)
    }
    if (!ip || ip == '0.0.0.0' || !ipRxp.test(ip)) {
      toast(tRef.current('setting_lan_sync_no_wifi'), 'long')
      return
    }
    if (!serverOn) void startServer()
    setScanning(true)
    setDevices([])
    try {
      const found = await discoverLanDevices(ip)
      if (isUnmountedRef.current) return
      setDevices(found)
      if (!found.length) toast(tRef.current('setting_lan_sync_no_device'), 'long')
    } catch (e: any) {
      if (isUnmountedRef.current) return
      toast(tRef.current('setting_lan_sync_scan_failed', { message: e?.message ?? String(e) }), 'long')
    } finally {
      if (!isUnmountedRef.current) setScanning(false)
    }
  }, [scanning, syncing, myIp, serverOn, startServer])

  const startSync = useCallback((host: string) => {
    setSyncing(true)
    void syncFromLanHost(host, overwriteMode ? 'overwrite' : 'merge').then(stats => {
      if (isUnmountedRef.current) return
      setSyncing(false)
      showStats(stats)
    }).catch((err: Error) => {
      if (isUnmountedRef.current) return
      setSyncing(false)
      let message
      switch (err.message) {
        case 'connect':
        case 'closed':
          message = tRef.current('setting_lan_sync_err_connect')
          break
        case 'timeout':
          message = tRef.current('setting_lan_sync_err_timeout')
          break
        default:
          message = err.message
      }
      toast(tRef.current('setting_lan_sync_failed', { message }), 'long')
    })
  }, [overwriteMode, showStats])

  const handleDevicePress = useCallback((device: LanSyncDevice) => {
    if (syncing || scanning) return
    if (overwriteMode) {
      void (async() => {
        const confirmed = await confirmDialog({
          title: tRef.current('setting_lan_sync_overwrite'),
          message: tRef.current('setting_lan_sync_overwrite_confirm'),
        })
        if (!confirmed || isUnmountedRef.current) return
        startSync(device.host)
      })()
      return
    }
    startSync(device.host)
  }, [overwriteMode, syncing, scanning, startSync])

  return (
    <Section title={t('setting_lan_sync')}>
      <View style={styles.desc}>
        <Text size={13} color={theme['c-font-label']}>{t('setting_lan_sync_desc')}</Text>
      </View>
      {myIp && myIp != '0.0.0.0' && ipRxp.test(myIp)
        ? <View style={styles.row}>
            <Text size={12} color={theme['c-font-label']}>{t('setting_lan_sync_my_address', { address: myIp })}</Text>
          </View>
        : null}
      <View style={styles.row}>
        <Button onPress={() => { void handleScan() }} disabled={scanning || syncing}>
          {scanning ? t('setting_lan_sync_searching') : t('setting_lan_sync_search')}
        </Button>
        {hostStatus
          ? <Text size={12} color={theme['c-primary']} style={styles.status}>{hostStatus}</Text>
          : null}
      </View>
      {devices.length
        ? <View style={styles.deviceList}>
            <Text size={13} color={theme['c-font-label']}>{t('setting_lan_sync_found')}</Text>
            {devices.map(d => (
              <View key={d.host} style={styles.deviceRow}>
                <Button onPress={() => handleDevicePress(d)} disabled={syncing || scanning}>
                  {t('setting_lan_sync_device_item', { host: d.host })}
                </Button>
              </View>
            ))}
          </View>
        : null}
      <CheckBoxItem
        check={overwriteMode}
        label={t('setting_lan_sync_overwrite')}
        onChange={setOverwriteMode}
        helpTitle={t('setting_lan_sync_overwrite')}
        helpDesc={t('setting_lan_sync_overwrite_help')} />
    </Section>
  )
})

const styles = createStyle({
  desc: {
    paddingBottom: 10,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    paddingTop: 5,
    paddingBottom: 5,
  },
  status: {
    flexShrink: 1,
  },
  deviceList: {
    paddingTop: 4,
    paddingBottom: 4,
  },
  deviceRow: {
    flexDirection: 'row',
    paddingTop: 5,
    paddingBottom: 5,
  },
})