# 来源资料

每个资料类型对应 `fixtures/` 下同名的 UTF-8 JSON 文件。顶层是记录数组，`id` 是这份来源资料内的行号。
文件中的时间字符串如果含 `Z` 则使用 UTC，其他完整时刻含本地偏移。资料保留各来源分别报告的事实，某个来源版本可能先于另一个来源取得。
不同来源的业务字段按下表对应。空值表示该记录未提供该字段。

| 文件 | 字段说明 |
| --- | --- |
| `campaign.json` | originCity 是认定起点，overnights 和 checkpoints 是旅行参与范围，rateCents 是单名合格游客奖励 |
| `booking.json` | travelerKey 是非个人信息的可关联标识，sponsor 是送客方，groupNo 是送客凭证。confirmedAt 是平台报备受理时间，consent 引用游客同意凭据。 |
| `visit.json` | place 与 occurredAt 表示真实发生的抵达或入住，corrects 是旅宿/合作方的更正引用 |
| `refund.json` | settleRef 为财政实拨记录，reasons 中列出临时悬置的资格份额。state 是财政记录上的拨款或核查状态，booking 引到获批报备。 |
| `consent.json` | agreedAt 是游客的同意发生时间，sponsor 和 campaign 界定其授权归属。 |
