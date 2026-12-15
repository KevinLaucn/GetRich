import React from 'react';
import type { HTMLAttributes } from 'react';
import { Facebook, Instagram, MessagesSquare } from 'lucide-react';
import whatsappLogo from '@/assets/brands/integrations/whatsapp.svg';

export interface WeChatIconProps extends HTMLAttributes<HTMLSpanElement> {
  size?: number | string;
}

function WeChatIcon({ size: _size, className, ...props }: WeChatIconProps) {
  return <span {...props} className={(className ?? '') + ' cx-wechat-icon'} />;
}

function WhatsAppIcon({ className }: { className?: string }) {
  return <img src={whatsappLogo} alt="" className={className} />;
}

export const chatChannelIcons = {
  web: MessagesSquare,
  instagram: Instagram,
  facebook: Facebook,
  whatsapp: WhatsAppIcon,
  wechat: WeChatIcon,
};

export type ChatChannel = keyof typeof chatChannelIcons;
