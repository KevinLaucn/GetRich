import React from 'react';
import type { HTMLAttributes } from 'react';
import { Facebook, Instagram, MessagesSquare } from 'lucide-react';

export interface WeChatIconProps extends HTMLAttributes<HTMLSpanElement> {
  size?: number | string;
}

function WeChatIcon({ size: _size, className, ...props }: WeChatIconProps) {
  return <span {...props} className={(className ?? '') + ' cx-wechat-icon'} />;
}

export const chatChannelIcons = {
  web: MessagesSquare,
  instagram: Instagram,
  facebook: Facebook,
  wechat: WeChatIcon,
};

export type ChatChannel = keyof typeof chatChannelIcons;
