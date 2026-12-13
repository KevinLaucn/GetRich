import { FileText } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { Badge } from '@/components/reui/badge';
export function InquiryDetails({ form, close }) {
  const fields = {
    提交人: form.customer,
    联系方式: form.contact,
    提交时间: `${form.date} ${form.time}（北京时间）`,
    收货国家: form.country,
    想做什么: form.name,
    数量: `${form.quantity} 件`,
    规格及工艺: form.spec,
    备注: form.note,
  };
  return (
    <Modal title="独立站询价表单" close={close}>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="info-light">独立站表单</Badge>
          <span className="text-xs text-muted-foreground">{form.id} · 本地演示</span>
        </div>
        <dl className="flex flex-col gap-3">
          {Object.entries(fields).map(([label, value]) => (
            <div key={label} className="flex flex-col gap-1 border-b border-border pb-3">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="break-words">{value || '未填写'}</dd>
            </div>
          ))}
        </dl>
        <section aria-label="询价附件">
          <h3 className="mb-2 text-sm font-medium">附件</h3>
          {form.files.length ? (
            <ul className="flex flex-col gap-2">
              {form.files.map((file) => (
                <li key={file} className="flex items-start gap-2 text-sm">
                  <FileText className="size-4 shrink-0" />
                  <span className="break-all">{file}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">未附文件</p>
          )}
          <p className="mt-3 text-xs text-muted-foreground">
            附件为模拟文件名，尚无可下载内容；此表单不计入“邮件已报价、等客户回复”。
          </p>
        </section>
      </div>
    </Modal>
  );
}
