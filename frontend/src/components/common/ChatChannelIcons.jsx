import React from 'react';
import { Facebook, Instagram, MessagesSquare } from 'lucide-react';

function WeChatIcon({ size: _size, className, ...props }) {
  return <span {...props} className={className + ' cx-wechat-icon'} />;
}

export const chatChannelIcons = { web: MessagesSquare, instagram: Instagram, facebook: Facebook, wechat: WeChatIcon };
