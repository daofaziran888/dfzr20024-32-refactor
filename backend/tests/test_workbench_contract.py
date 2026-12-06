"""工作台共享取数/动作接口约定测试：稳定游标、id 去重、动作回执幂等。"""
import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from fastapi.testclient import TestClient

from app.main import app
from app.store import store

client = TestClient(app)


def _add_books(count: int, name: str = "同名古籍") -> list[int]:
    ids = []
    for index in range(count):
        resp = client.post("/api/book", json={
            "values": {
                "书名": f"{name}第{index + 1}册",
                "著者": "同一著者",
                "版本年代": "清光绪刻本",
                "馆藏编号": f"BK-SAME-{index + 1}",
            }
        })
        entry = resp.json()["entry"]
        ids.append(entry["id"])
        store_confirm = client.post(
            f"/api/book/{entry['id']}/actions",
            json={"action": "提交确认", "request_id": f"seed-{entry['id']}"},
        )
        assert store_confirm.json()["ok"] is True
    return ids


def test_cursor_pagination_has_no_duplicates_or_gaps():
    """翻页期间第一页记录被确认，后续页用 after 游标仍不重复、不遗漏。"""
    ids = _add_books(230)
    first = client.get("/api/book?page=1&size=200").json()
    first_ids = [row["id"] for row in first["items"]]
    cursor = first_ids[-1]

    # 另一位馆员确认第一页中的一条记录（状态变化不应改变记录集合）
    client.post(f"/api/book/{first_ids[10]}/actions", json={
        "action": "撤回记录", "request_id": "other-librarian-1"})

    resp = client.get(f"/api/book?page=2&size=200&after={cursor}")
    assert resp.status_code == 200
    data = resp.json()
    page2_ids = [row["id"] for row in data["items"]]
    assert all(entry_id > cursor for entry_id in page2_ids)
    assert len(set(first_ids + page2_ids)) == len(first_ids + page2_ids)
    assert set(page2_ids) <= set(ids)
    assert len(page2_ids) >= 30
    assert data["total"] >= 230

    # 同一状态下偏移翻页与游标翻页取得相同的后段编号
    offset = client.get("/api/book?page=2&size=200").json()
    assert [row["id"] for row in offset["items"]] == page2_ids


def test_filter_semantics_unchanged():
    """按书名、著者的模糊匹配保持原有大小写/包含语义。"""
    resp = client.get("/api/book?书名=同名古籍")
    assert resp.status_code == 200
    data = resp.json()
    assert data["total"] >= 1
    assert all("同名古籍" in row["书名"] for row in data["items"])

    resp = client.get("/api/book?著者=同一著者")
    assert all(row["著者"] == "同一著者" for row in resp.json()["items"])

    resp = client.get("/api/restore?修复师=张")
    assert all("张" in row.get("修复师", "") for row in resp.json()["items"])


def test_list_rows_correspond_to_real_records():
    """列表返回的每一行都对应真实的模块记录和编号。"""
    resp = client.get("/api/book?page=1&size=50")
    rows = resp.json()["items"]
    for row in rows:
        single = client.get(f"/api/book/{row['id']}")
        assert single.status_code == 200
        assert single.json()["id"] == row["id"]


def test_action_retry_with_same_request_id_returns_original_receipt():
    """同一 requestId 重试只返回原回执，不会把确认动作再做一遍。"""
    resp = client.post("/api/book", json={"values": {
        "书名": "幂等测试古籍", "著者": "测试", "版本年代": "清刻本"}})
    book_id = resp.json()["entry"]["id"]

    first = client.post(f"/api/book/{book_id}/actions", json={
        "action": "提交确认", "request_id": "retry-check-1"})
    assert first.json()["ok"] is True
    first_status = first.json()["entry"]["status"]

    # 撤回后，用同一 requestId 重试不能重新执行“提交确认”
    client.post(f"/api/book/{book_id}/actions", json={
        "action": "撤回记录", "request_id": "retry-check-2"})
    replay = client.post(f"/api/book/{book_id}/actions", json={
        "action": "提交确认", "request_id": "retry-check-1"})
    assert replay.json()["ok"] is True
    assert replay.json()["entry"]["status"] == first_status
    current = client.get(f"/api/book/{book_id}").json()
    assert current["status"] == "已撤回"


def test_request_id_cannot_be_reused_for_different_action():
    resp = client.post("/api/book", json={"values": {
        "书名": "冲突测试古籍", "著者": "测试", "版本年代": "清刻本"}})
    book_id = resp.json()["entry"]["id"]
    client.post(f"/api/book/{book_id}/actions", json={
        "action": "提交确认", "request_id": "shared-id"})
    conflict = client.post(f"/api/book/{book_id + 1}/actions", json={
        "action": "提交确认", "request_id": "shared-id"})
    assert conflict.json()["ok"] is False
    assert "请求编号" in conflict.json()["message"]


def test_idempotency_header_alias_supported():
    resp = client.post("/api/book", json={"values": {
        "书名": "头部幂等古籍", "著者": "测试", "版本年代": "清刻本"}})
    book_id = resp.json()["entry"]["id"]
    first = client.post(
        f"/api/book/{book_id}/actions",
        json={"action": "提交确认"},
        headers={"Idempotency-Key": "header-key-1"},
    )
    second = client.post(
        f"/api/book/{book_id}/actions",
        json={"action": "提交确认"},
        headers={"Idempotency-Key": "header-key-1"},
    )
    assert first.json()["entry"]["status"] == second.json()["entry"]["status"]


def test_single_entry_lookup_is_independent_of_list_completeness():
    """单条记录接口不依赖翻页列表是否完整，可独立核验已选编号。"""
    target_id = 200
    assert client.get(f"/api/book/{target_id}").status_code == 200
    assert client.get("/api/book/99999").status_code == 404
