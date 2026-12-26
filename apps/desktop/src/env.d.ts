interface ImportMetaEnv {
  /** 测试版：界面用打包进来的 */
  readonly VITE_LOCAL_UI: boolean
  /** 安装包连接的服务器，构建时确定 */
  readonly VITE_DESKTOP_SERVER: string
}
interface ImportMeta {
  readonly env: ImportMetaEnv
}
