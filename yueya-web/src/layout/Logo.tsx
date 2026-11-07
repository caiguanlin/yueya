import { useId } from 'react'

interface LogoProps {
  /** 边长，默认 36 */
  size?: number
  className?: string
}

/**
 * 阅芽标志：emerald 圆角方块里镂空一株芽，一大一小两片叶，茎从底边外长进来。
 * 镂空用 mask 做成真正的透明，放在任何底色上都成立；mask id 用 useId 保证同页多实例不冲突。
 */
export default function Logo({ size = 36, className }: LogoProps) {
  const maskId = `yueya-logo-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="36" height="36">
        <rect width="36" height="36" fill="#fff" />
        <g fill="#000" stroke="#000" strokeWidth="1" strokeLinejoin="round">
          {/* 茎：起点在方块外，穿过底边 */}
          <path d="M17.5 40 C17.5 32 17.5 24 18 17" fill="none" strokeWidth="3.5" strokeLinecap="round" />
          {/* 大叶 */}
          <path d="M18 17 C14 17.5 8 14.5 7.5 8 C13 7.5 17.5 12.5 18 17 Z" />
          {/* 小叶 */}
          <path d="M18 19 C21 19.5 25.5 17.5 26 13 C22 12.5 18.5 15.5 18 19 Z" />
        </g>
      </mask>
      <rect width="36" height="36" rx="8" fill="#059669" mask={`url(#${maskId})`} />
    </svg>
  )
}
