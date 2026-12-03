# ADR-006: 새 저장소 및 별도 Firebase 프로젝트 운영

- 상태: 승인됨 (찬식님 결정 TG 4496 1a, 2026-12-02). 저장소 운반 방식은 2026-12-03 09:00 KST 결정(t738s3659)으로 갱신
- 단계: S1-1
- 근거 문서: 설계서 v1.8 §16, 업무지시서 v2.0 Part1 §0·§1.4

## 맥락

- 원콜 V2는 현행 앱(약 5만 3천 줄, `fhdps89/AICall`)을 버리고 핵심 루프(실수 → 다음 날 6분 강의 → 다시 말해 보기)와 LLM 강의 코치만 새로 짓는다.
- Google AI Studio는 앱 하나에 저장소 하나를 연결해 Pull + Republish로 배포한다. 같은 저장소에 새 브랜치를 쓰면 배포 실수로 라이브 앱을 덮어쓸 위험이 크다.
- 현행 앱과 같은 Firebase 프로젝트를 쓰면 개발·QA 중 현행 앱의 일일 쓰기 한도(2만 건)를 갉아먹거나 실데이터를 오염시킬 수 있다.
- AI Studio는 앱을 다른 GitHub 저장소로 재연결할 수 없다. 그래서 V2 시험 서버는 기존 AIS 앱이 `fhdps89/AICall`의 `main`을 Pull하는 방식으로 올린다(t735s3634, t738s3659).

## 결정

1. **정본 개발 저장소는 `fhdps89/AICall-V2`(private)** 로 한다. 이름은 TG 4496 1a로 확정했다.
2. **배포 운반**: AIS가 재연결을 못 하므로, 기존 앱이 `fhdps89/AICall` `main`을 Pull한다. 이 저장소 `main`에는 `AICall-V2` 트리가 일반 커밋으로 올라와 있다. 구 앱(v2.10.0) 롤백은 브랜치 `backup/v2.10.0-pre-v2-20261203`과 태그 `v2.10.0-final`로 한다. 개발·리뷰·단계 PR의 정본은 계속 `AICall-V2`다.
3. **데이터는 별도 Firebase 프로젝트 `aicall-v2`** 를 쓴다. Spark(무료)로 시작하고, Authentication(Google 로그인 1종)과 Cloud Firestore(`(default)` DB)만 켠다. Cloud Storage 버킷은 만들지 않는다(Blaze가 필요함). 완성 오디오는 드라이브 V2 전용 폴더에 두고 Firestore에는 메타데이터만 둔다.
4. **현행 Firebase 프로젝트(`gen-lang-client-0592656565`)는 읽지도 쓰지도 변경하지도 않는다.** 현행 앱·현행 저장소 접근·변경 금지는 업무지시서 §1.4가 정한 규칙이다.
5. 비밀 값은 저장소에 두지 않는다. 필요한 이름만 문서에 있고 값은 찬식님이 AI Studio Secrets에 직접 넣는다. 필수 비밀이 없으면 서버는 기동하지 않는다(fail-closed).

## 결과

- 현행 앱과 데이터·할당량이 분리되어, V2 개발·QA가 현행 사용자 데이터와 일일 한도에 영향을 주지 않는다.
- 개발 저장소(`AICall-V2`)와 배포 저장소(`AICall` `main`)가 달라서, 운반(트리 반영) 단계가 필요하고 두 저장소의 `main`이 어긋나지 않는지 확인해야 한다. 이 운반 절차는 EL이 맡는다.
- AIS를 `AICall` `main`에 Pull하고 Republish하면 지금 사용자 앱은 내려간다. 롤백 경로(위 백업 브랜치·태그)를 유지해야 한다.
- `aicall-v2` Firebase 프로젝트와 새 AIS 앱 설정은 찬식님 브라우저 작업이고, 이 ADR 작성 시점의 생성 여부는 PROJECT_CONTEXT.md를 따른다.
- 별도 프로젝트라서 `firestore.rules`·인덱스를 `aicall-v2`에 따로 게시해야 한다(S1-2).
