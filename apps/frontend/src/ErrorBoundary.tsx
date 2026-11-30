import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}
interface State {
  error: Error | null;
}

/**
 * «اتاق فیوز» کل مینی‌اپ:
 * هر کرشی (حتی شکست بارگذاری چانک‌های تنبل مثل صفحهٔ اقتصاد) اینجا گرفته می‌شود؛
 * صفحه سفید/خالی هرگز نمایش داده نمی‌شود — به‌جایش پیامِ خطا + دکمهٔ تلاش دوباره.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // در مینی‌اپ لاگ سمت کاربر به‌درد توسعه نمی‌خورد ولی حداقل در کنسول می‌ماند
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  private retry = () => {
    // تازه‌سازی کامل صفحه — اگر چانک قدیمی بود، HTML تازه چانک‌های تازه را می‌آورد
    window.location.reload();
  };

  render() {
    if (this.state.error) {
      return (
        <div className="mx-auto mt-12 max-w-md px-4 text-center">
          <div className="text-4xl">⚠️</div>
          <p className="mt-3 text-sm font-bold text-slate-100">این بخش با خطا مواجه شد.</p>
          <p className="mt-2 break-words text-[11px] leading-5 text-slate-400" dir="ltr">
            {this.state.error.message || 'Unknown error'}
          </p>
          <button className="ww-btn ww-btn-primary mt-4" onClick={this.retry}>
            تلاش دوباره (تازه‌سازی)
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
