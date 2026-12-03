// ── 合約條款預設內容的英文／日文閱讀版（僅供會員端畫面閱讀對照，簽署與 PDF 仍以中文版為準）──────
// 2026-12-03：會員端用英日文介面時，定期票服務同意書的條款原本只有中文。
// 對應 contractTermsDefaults.js 的 DEFAULT_PASS_TERMS（格式約定相同：空白行斷段、行首「數字. 」為段落標題、
// 「・」開頭為條列、{{token}} 為樣板變數，需與中文版逐段對應）。
// 使用規則（見 routes/settings.js /contract-terms/member）：設定頁儲存的中文條款與預設完全相同時才回傳這份翻譯；
// 員工改過中文條款後，除非另外存了 passEn／passJa，否則英日文介面退回顯示中文，避免翻譯與中文內容不一致。
const PASS_TERMS_EN = `1. Review Period
All terms of this service have a three-day review period. A full refund is available before you start using the service.

2. Services Provided by Party B
During business hours, Party B shall provide the following:
・Qualified sports equipment and facilities in normal working condition, with signage and usage instructions in Chinese.
・Warning signs about hazards that may result from improper use, and instructions on emergency procedures, posted in a conspicuous place for each facility.

3. No Fee Increase
Party B shall not raise the fees agreed above unless Party A agrees.

4. Reasons for Suspension and Extension
If any of the following applies, Party A may apply for suspension and extension, provided Party A submits supporting documents in advance showing one of the reasons below. Party B shall suspend the membership within seven working days, and the validity period will be extended accordingly:
・Overseas for more than one month.
・Injury, illness, or physical discomfort that makes exercise unsuitable.
・Pregnancy, childcare, or caring for parents.
・Military service that makes it difficult to perform the contract.
・Job transfer or relocation that makes it difficult to perform the contract.
・Other reasons that make it difficult to perform the contract.

5. Termination of the Contract
・If the contract is terminated for reasons attributable to Party A, after deducting a handling fee of NT\${{refundFee}}, the balance will be refunded to Party A in proportion to the unexpired period. The refund will be remitted to the financial account designated by Party A within 10 working days.
・If the contract is terminated for reasons not attributable to Party A, no handling fee will be deducted, and the balance will be refunded to Party A in proportion to the unexpired period. The refund will be remitted to the financial account designated by Party A within 10 working days.

6. Notice of Termination
Party A may notify Party B by submitting an online form.

7. Assignment of the Contract to a Third Party
・Before the contract period ends, Party A may assign the contract to a third party with Party B's consent. The contents of the contract are not affected by the assignment.
・Only where agreed, Party B may charge Party A the necessary cost of handling the assignment above: NT\${{transferFee}}.

8. Notice of Changes to Party B's Services
If the services or hours provided by Party B change, Party B must give prior notice at least 24 hours before the originally scheduled start time. The agreed method of notice:
・Announcement on Party B's website: app.redrocktaiwan.com
・If Party B does not give notice in the manner and time above, Party A may request Party B to provide a compensation plan acceptable to Party A within 7 days.

9. Gift Terms and Their Effect
No gifts.

10. Membership Point Transfer
No point transfer required.

11. Consumer Information and Advertising
Party B's advertisements form part of the contract. Party B shall ensure that its advertising is truthful, and its obligations to Party A shall not be less than what the advertising states.

12. Jurisdiction by Agreement
If litigation arises from this contract, both parties agree that the Hsinchu District Court shall be the court of first instance, without excluding the application of the small-claims courts under Article 47 of the Consumer Protection Act or Article 28, Paragraph 2 and Article 436-9 of the Code of Civil Procedure.

(This English text is provided for reference only. The Chinese version prevails.)`;

const PASS_TERMS_JA = `1. 審査期間
本サービスに関する条項には3日間の審査期間があり、ご利用開始前であれば全額返金いたします。

2. 乙が提供するサービス内容
乙は営業時間内に、以下のサービスを提供します：
・正常にご利用いただける適格な運動器具・設備、ならびに中国語の表示と使用説明。
・各設備の目立つ場所に、不適切な使用により生じ得る危険についての警告表示と、緊急時の対処方法の説明を掲示すること。

3. 料金の値上げ禁止
乙は、甲の同意がある場合を除き、上記で合意した料金を値上げしてはなりません。

4. 一時停止および延長の事由
甲は、以下のいずれかに該当する場合、一時停止および延長を申請できます。事前にいずれかの事由を証明する書類の提出が必要です。乙は7営業日以内に会員資格を一時停止し、有効期間を繰り延べます：
・1か月を超える海外滞在。
・負傷、病気または体調不良により運動が適さない場合。
・妊娠、育児、親の介護の必要。
・兵役により履行が困難な場合。
・異動または転居により履行が困難な場合。
・その他の事由により履行が困難な場合。

5. 契約の終了
・甲の責めに帰すべき事由による契約終了の場合、手数料 {{refundFee}} 元を差し引いた上で、未経過期間の割合に応じた残額を甲に返金します。返金は10営業日以内に甲の指定する金融口座へ振り込みます。
・甲の責めに帰さない事由による契約終了の場合、手数料は差し引かず、未経過期間の割合に応じた残額を甲に返金します。返金は10営業日以内に甲の指定する金融口座へ振り込みます。

6. 契約終了の通知
甲は、オンラインフォームにより乙へ通知できます。

7. 第三者への契約の譲渡
・甲は、契約期間満了前に乙の同意を得て、契約を第三者に譲渡できます。契約内容は譲渡によって影響を受けません。
・乙は、約定がある場合に限り、前項の譲渡の処理に必要な費用 {{transferFee}} 元を甲に請求できます。

8. 乙のサービス変更の通知
乙が提供するサービス内容・時間に変更がある場合は、事前に通知する必要があり、当初の開始時刻の24時間以上前でなければなりません。通知方法は以下のとおりです：
・乙のウェブサイトでの告知：app.redrocktaiwan.com
・乙が上記の時間・方法で通知しなかった場合、甲は乙に対し、7日以内に甲が同意する補償案の提示を求めることができます。

9. 景品条項とその効果
景品はありません。

10. 会員資格のポイント移行
ポイント移行の必要はありません。

11. 消費者情報および広告
乙の広告はすべて契約内容となります。乙は広告内容が真実であることを確保し、甲に対する義務は前項の広告内容を下回ってはなりません。

12. 合意管轄
本契約に関して訴訟が生じた場合、双方は新竹地方裁判所を第一審の管轄裁判所とすることに合意します。ただし、消費者保護法第47条、または民事訴訟法第28条第2項および第436条の9に定める少額訴訟の管轄裁判所の適用を排除するものではありません。

（本日本語訳は参考用です。内容は中国語版が優先します。）`;


const COURSE_TERMS_EN = `1. Review Period
All terms relating to courses and services have a three-day review period. A full refund is available before classes begin. If a course cannot be completed within the scheduled period, suspension or postponement may be arranged under the leave rules.

2. Reasons for Extension or Refund
An extension or refund may be arranged for any of the following reasons, provided supporting documents are submitted in advance showing one of them:
・Overseas for more than one month.
・Injury, illness, or physical discomfort that makes exercise unsuitable.
・Pregnancy, childcare, or caring for parents.
・Military service that makes it difficult to perform the contract.
・Job transfer or relocation that makes it difficult to perform the contract.
・Other reasons that make it difficult to perform the contract.

3. Termination, Transfer and Cancellation
A course may be transferred once within the current term. The transfer fee is NT\${{transferFee}}.
If Party A terminates the course for personal reasons, Party A may apply for a refund:
・Refund formula: refund = value of remaining sessions − handling fee. Price per session = course fee ÷ total sessions. Remaining sessions = total sessions − sessions already held (counted by sessions held, regardless of whether the student attended or took leave).
・Handling fee: if the refund is requested before the course starts, {{preStartFeeRate}}% of the total course fee is charged; if requested after the course starts, {{postStartFeeRate}}% of the value of the remaining sessions is charged.

4. Notice of Changes to Party B's Services
If the services or hours provided by Party B change, Party B must give prior notice at least 24 hours before the originally scheduled start time. The agreed method of notice:
・Announcement on Party B's website: app.redrocktaiwan.com
・If Party B does not give notice in the manner and time above, Party A may request Party B to provide a makeup plan acceptable to Party A within 7 days.

5. Termination for Reasons Not Attributable to Either Party
If force majeure such as natural disasters, war, or the enactment or amendment of government laws, or other reasons not attributable to either party, make it difficult to complete the services under this contract, either party may terminate the contract. Party B shall refund the balance to Party A based on the sessions not yet provided (including any sessions given as a gift), without charging any handling fee, penalty, or any other fee.

6. Termination for Reasons Not Attributable to Party B
If Party A engages in serious misconduct that affects Party B's operations and does not stop after being warned, Party B may terminate the contract and shall refund the balance to Party A based on the sessions not yet provided (including any sessions given as a gift), without charging any handling fee, penalty, or any other fee.

7. Termination for Reasons Attributable to Party B
If Party B becomes unable to continue providing the agreed services (including any sessions given as a gift) for reasons attributable to Party B, it shall refund the balance to Party A based on the sessions not yet provided, without charging any handling fee, penalty, or any other deduction.

8. Is a Reservation Required?
When taking part in coaching services, Party A must attend on time according to the scheduled class times.

9. Handling of Failure to Attend at the Agreed Time
If Party A cannot attend a coaching session at the agreed time, Party A must notify Party B in advance. If Party A does not give notice in the manner and time above, Party B may decline to offer a makeup session.

10. Gift Terms and Their Effect
Free entry for a certain period.

11. Consumer Information and Advertising
Party B's advertisements form part of the contract. Party B shall ensure that its advertising is truthful, and its obligations to Party A shall not be less than what the advertising states.

12. Jurisdiction by Agreement
If litigation arises from this contract, both parties agree that the Hsinchu District Court shall be the court of first instance, without excluding the application of the small-claims courts under Article 47 of the Consumer Protection Act or Article 28, Paragraph 2 and Article 436-9 of the Code of Civil Procedure.

(This English text is provided for reference only. The Chinese version prevails.)`;

const COURSE_TERMS_JA = `1. 審査期間
コースおよびサービスに関する条項には3日間の審査期間があり、授業開始前であれば全額返金いたします。コースをスケジュールの期間内に消化できない場合は、欠席規定に従って一時停止・延期の手続きができます。

2. 延長または返金の事由
以下のいずれかに該当する場合、延長または返金の手続きができます。事前にいずれかの事由を証明する書類の提出が必要です：
・1か月を超える海外滞在。
・負傷、病気または体調不良により運動が適さない場合。
・妊娠、育児、親の介護の必要。
・兵役により履行が困難な場合。
・異動または転居により履行が困難な場合。
・その他の事由により履行が困難な場合。

3. コースの終了、譲渡および解約
コースは当期の期間内に1回に限り譲渡できます。譲渡手数料は {{transferFee}} 元です。
甲が個人的な理由でコースを終了する場合、返金を申請できます：
・返金額の計算式：返金額＝残り回数分の料金－手数料。1回あたりの単価＝コース料金÷総回数。残り回数＝総回数－開講済みの回数（受講生の出席・欠席にかかわらず、開講済みの日数で計算します）。
・手数料の割合：開講前の返金申請は、コース料金総額の {{preStartFeeRate}}% を、開講後の返金申請は、残り回数分の料金の {{postStartFeeRate}}% を手数料としていただきます。

4. 乙のサービス変更の通知
乙が提供するサービス内容・時間に変更がある場合は、事前に通知する必要があり、当初の開始時刻の24時間以上前でなければなりません。通知方法は以下のとおりです：
・乙のウェブサイトでの告知：app.redrocktaiwan.com
・乙が上記の時間・方法で通知しなかった場合、甲は乙に対し、7日以内に甲が同意する振替案の提示を求めることができます。

5. 双方の責めに帰さない事由による終了とその効果
天災、戦争、政府の法令の新設・変更などの不可抗力、またはその他双方の責めに帰さない事由により、本契約のサービスの完了が困難となった場合、いずれの当事者も契約を終了できます。乙は、未提供の回数（贈与されたサービス回数を含む）に基づき残額を甲に返金し、手数料、違約金その他いかなる名目の費用も徴収できません。

6. 乙の責めに帰さない事由による終了とその効果
甲に乙の運営に影響を及ぼす重大な不当行為があり、勧告しても改まらない場合、乙は契約を終了でき、未提供の回数（贈与されたサービス回数を含む）に基づき残額を甲に返金します。手数料、違約金その他いかなる名目の費用も徴収できません。

7. 乙の責めに帰すべき事由による終了とその効果
乙の責めに帰すべき事由により約定のサービス（贈与されたサービス回数を含む）を継続して提供できなくなった場合、未提供の回数に基づき残額を甲に返金します。手数料、違約金その他いかなる名目の控除も行いません。

8. 甲は予約をしないと利用できませんか？
甲がコーチのサービスに参加する際は、あらかじめ決められたコースの時間帯に時間どおり参加する必要があります。

9. 約定の時間に参加しなかった場合の取り扱い
甲が約定の時間にコーチのサービスに参加できない場合は、事前に通知する必要があります。甲が上記の時間・方法で通知しなかった場合、乙は振替を行わないことができます。

10. 景品条項とその効果
一定期間の無料入場。

11. 消費者情報および広告
乙の広告はすべて契約内容となります。乙は広告内容が真実であることを確保し、甲に対する義務は前項の広告内容を下回ってはなりません。

12. 合意管轄
本契約に関して訴訟が生じた場合、双方は新竹地方裁判所を第一審の管轄裁判所とすることに合意します。ただし、消費者保護法第47条、または民事訴訟法第28条第2項および第436条の9に定める少額訴訟の管轄裁判所の適用を排除するものではありません。

（本日本語訳は参考用です。内容は中国語版が優先します。）`;

module.exports = { PASS_TERMS_EN, PASS_TERMS_JA, COURSE_TERMS_EN, COURSE_TERMS_JA };
