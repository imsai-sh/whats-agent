interface ImportMetaEnv {
  /** 安装包连接的服务器，构建时确定 */
  readonly VITE_DESKTOP_SERVER: string
}
interface ImportMeta {
  readonly env: ImportMetaEnv
}
