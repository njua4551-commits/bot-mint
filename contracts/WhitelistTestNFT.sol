// SPDX-License-Identifier: MIT
pragma solidity 0.8.31;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/**
 * NFT de prueba para Monad Testnet.
 *
 * La whitelist es explícita para que el bot pueda consultar
 * isWhitelisted(address) sin conocer datos privados ni una Merkle proof.
 * No contiene lógica para saltarse la whitelist.
 */
contract WhitelistTestNFT is ERC721, Ownable2Step, Pausable, ReentrancyGuard {
    uint256 public immutable maxSupply;
    uint256 public immutable maxPerWallet;
    uint256 public immutable mintPrice;

    uint256 public totalMinted;
    bool public saleActive;
    string private baseTokenURI;

    mapping(address => bool) private whitelist;
    mapping(address => uint256) public mintedBy;

    error InvalidConfiguration();
    error SaleClosed();
    error NotWhitelisted();
    error InvalidQuantity();
    error WalletLimitExceeded();
    error SoldOut();
    error IncorrectPayment();
    error TransferFailed();

    event SaleStatusChanged(bool active);
    event WhitelistUpdated(address indexed account, bool allowed);
    event Minted(address indexed account, uint256 quantity, uint256 firstTokenId);

    constructor(
        string memory name_,
        string memory symbol_,
        string memory baseURI_,
        uint256 maxSupply_,
        uint256 maxPerWallet_,
        uint256 mintPrice_,
        address initialOwner
    ) ERC721(name_, symbol_) Ownable(initialOwner) {
        if (
            block.chainid != 10143 ||
            initialOwner == address(0) ||
            maxSupply_ == 0 ||
            maxPerWallet_ == 0 ||
            maxPerWallet_ > maxSupply_
        ) revert InvalidConfiguration();

        maxSupply = maxSupply_;
        maxPerWallet = maxPerWallet_;
        mintPrice = mintPrice_;
        baseTokenURI = baseURI_;
    }

    function isWhitelisted(address account) external view returns (bool) {
        return whitelist[account];
    }

    function setWhitelist(address[] calldata accounts, bool allowed)
        external
        onlyOwner
    {
        for (uint256 i; i < accounts.length; ++i) {
            if (accounts[i] == address(0)) revert InvalidConfiguration();
            whitelist[accounts[i]] = allowed;
            emit WhitelistUpdated(accounts[i], allowed);
        }
    }

    function setSaleActive(bool active) external onlyOwner {
        saleActive = active;
        emit SaleStatusChanged(active);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // Preserve the ability to administer the whitelist and withdraw test funds.
    function renounceOwnership() public pure override {
        revert InvalidConfiguration();
    }

    // Signature intentionally matches the bot's automatic mint candidates.
    function mint(uint256 quantity) external payable {
        _mintFor(msg.sender, quantity);
    }

    function _mintFor(address account, uint256 quantity) internal whenNotPaused nonReentrant {
        if (!saleActive) revert SaleClosed();
        if (!whitelist[account]) revert NotWhitelisted();
        if (quantity == 0 || quantity > maxPerWallet) revert InvalidQuantity();
        if (mintedBy[account] + quantity > maxPerWallet) revert WalletLimitExceeded();
        if (totalMinted + quantity > maxSupply) revert SoldOut();
        if (msg.value != mintPrice * quantity) revert IncorrectPayment();

        uint256 firstTokenId = totalMinted + 1;
        mintedBy[account] += quantity;
        totalMinted += quantity;

        for (uint256 i; i < quantity; ++i) {
            _safeMint(account, firstTokenId + i);
        }
        emit Minted(account, quantity, firstTokenId);
    }

    function tokenURI(uint256 tokenId)
        public
        view
        override
        returns (string memory)
    {
        _requireOwned(tokenId);
        return string.concat(baseTokenURI, Strings.toString(tokenId), ".json");
    }

    function withdraw(address payable recipient) external onlyOwner nonReentrant {
        if (recipient == address(0)) revert InvalidConfiguration();
        (bool ok, ) = recipient.call{value: address(this).balance}("");
        if (!ok) revert TransferFailed();
    }

    receive() external payable {
        revert IncorrectPayment();
    }
}
