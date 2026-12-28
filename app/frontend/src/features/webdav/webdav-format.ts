export function formatWebDavBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function fileExtensionLabel(name: string): string {
  const idx = name.lastIndexOf('.');
  if (idx <= 0 || idx === name.length - 1) return '文件';
  return name.slice(idx + 1).toUpperCase();
}

export function fileExtensionLower(name: string): string {
  const idx = name.lastIndexOf('.');
  if (idx <= 0 || idx === name.length - 1) return '';
  return name.slice(idx + 1).toLowerCase();
}

export function parentDirectoryPath(entryPath: string): string {
  const clean = entryPath.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  if (idx <= 0) return '/';
  return clean.slice(0, idx);
}

export function webdavErrorMessage(error: unknown, fallback: string): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';
  switch (code) {
    case 'admin_required':
      return '仅管理员可以执行此操作。';
    case 'r2_not_configured':
      return '尚未配置 Cloudflare R2 私有存储，无法启用 WebDAV。';
    case 'r2_authentication_failed':
      return 'Cloudflare R2 访问密钥或存储桶权限校验失败。';
    case 'r2_transport_error':
    case 'r2_request_failed':
      return '暂时无法连接 Cloudflare R2 存储服务，请稍后重试。';
    case 'storage_unavailable':
      return '存储服务暂时不可用，请稍后重试。';
    case 'webdav_disabled':
      return 'WebDAV 服务当前未启用。';
    case 'configuration_changed':
      return '配置已被其他会话更新，已刷新最新状态，请重试。';
    case 'already_exists':
    case 'target_already_exists':
      return '目标路径已存在同名文件或文件夹。';
    case 'parent_directory_not_found':
      return '目标父级目录不存在。';
    case 'cannot_move_into_descendant':
      return '不能将文件夹移动到其自身或子目录中。';
    case 'username_already_exists':
      return '该用户名已被其他凭据占用，请换一个用户名。';
    case 'invalid_username':
      return '用户名仅支持 2–64 位小写字母、数字、点、下划线或连字符，且须以字母或数字开头。';
    case 'invalid_app_name':
      return '请填写 1–80 个字符的有效应用名称。';
    case 'invalid_folder_name':
    case 'invalid_entry_name':
    case 'invalid_filename':
      return '名称不能为空，且不能包含斜杠、反斜杠或非法路径片段。';
    case 'invalid_root_path':
      return '授权目录路径格式无效。';
    case 'too_many_directory_entries':
      return '目标目录包含条目过多，超出单次安全操作上限。';
    case 'payload_too_large':
      return '文件体积超出单文件上限（64 MB）。';
    case 'credential_reauthentication_required':
    case 'credential_reauthentication_failed':
      return '搞钱办登录密码验证失败。';
    case 'too_many_attempts':
      return '验证次数过多，请稍后重试。';
    case 'credential_changed':
      return '凭据已更新，请重新复制。';
    case 'credential_revoked':
      return '凭据已撤销。';
    case 'password_not_saved':
      return '旧凭据需重置一次后才能复制密码。';
    case 'not_found':
      return '目标文件、目录或凭据不存在。';
    default:
      return fallback;
  }
}
