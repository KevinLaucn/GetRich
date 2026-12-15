import { usd } from '@/lib/format';
import { Modal } from '@/components/common/Modal';
import { RecordStatusBadge } from '@/components/common/RecordStatusBadge';

export interface RecordDetailItem {
  id: string;
  name?: string;
  status: string;
  note?: string;
  spec?: string;
  channel?: string;
  customer?: string;
  due?: string;
  amount?: number;
  warehouse?: string;
  quantity?: number;
  contact?: string;
  company?: string;
  contactCount?: number;
  orderCount?: number;
  sales?: string | number;
  level?: string;
  lastContact?: string;
}

export interface RecordDetailsProps {
  detail: RecordDetailItem;
  close: () => void;
}

export function RecordDetails({ detail, close }: RecordDetailsProps) {
  return (
    <Modal title={detail.name} close={close}>
      <div className="detail">
        <div className="detail-tags">
          <code>{detail.id}</code>
          <RecordStatusBadge>{detail.status}</RecordStatusBadge>
        </div>
        <p>{detail.note ?? detail.spec}</p>
        <dl>
          {Object.entries({
            渠道: detail.channel,
            客户: detail.customer,
            规格: detail.spec,
            时间: detail.due,
            金额: detail.amount != null ? usd(detail.amount) : null,
            仓库: detail.warehouse,
            库存: detail.quantity,
            联系方式: detail.contact,
            公司: detail.company,
            联系人数: detail.contactCount,
            订单: detail.orderCount,
            销售额: detail.sales,
            客户等级: detail.level,
            上次沟通: detail.lastContact,
          })
            .filter(([, v]) => v != null)
            .map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </dl>
        <small>模拟记录 · 不影响真实业务</small>
      </div>
    </Modal>
  );
}
